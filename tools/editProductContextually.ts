import { TaskSession } from '../generated/prisma/client';
import { BotMessage } from '../types';
import { ToolContext } from './types';

export async function editProductContextually(
  ctx: ToolContext,
  userId: string | number, // Safely accept string or number
  userChatInput: string,
  lastInteractedProductId: string | null,
  taskSession: TaskSession
): Promise<BotMessage[]> {
  
  // 1. Resolve Target Product ID (Check explicit parameter first, then session memory)
  const anchor = (taskSession.sessionAnchor as Record<string, any>) || {};
  let targetId = lastInteractedProductId || anchor.targetId;

  // Try to resolve by TAG if targetId is missing but we have a TAG in memory
  if (!targetId && anchor.TAG) {
    try {
      const byTag = await ctx.prisma.product.findUnique({ where: { tag: anchor.TAG } });
      if (byTag) targetId = byTag.id;
    } catch (e) {
      // ignore
    }
  }

  if (!targetId) {
    return [{
      text: "🤖 AI: I understand you want to change an item, but I'm not sure which product you are referring to. Could you search for it or specify its tag/name?"
    }];
  }

  const numericTargetId = Number(targetId);
  if (isNaN(numericTargetId)) {
    return [{ text: "🤖 AI: Invalid product ID format." }];
  }

  // 2. Fetch the product (Added images, tag, and productType for the response UI)
  const listings: any[] = await ctx.prisma.$queryRaw`
    SELECT "id", "title", "userId", "description", "price", "images", "tag", "productType"
    FROM "Product" 
    WHERE "id" = ${numericTargetId} 
    LIMIT 1;
  `;

  if (listings.length === 0) {
    return [{ text: "🤖 AI: The product you are trying to edit no longer exists." }];
  }

  const targetedItem = listings[0];

  // 3. Security Check
  if (Number(targetedItem.userId) !== Number(userId)) {
    return [{
      text: `❌ Access Denied: You cannot modify this item. This product belongs to another marketplace vendor account.`
    }];
  }

  // 4. Extraction via LLM
  const extractionPrompt = `You are a product database updater engine. Identify updates requested by the user.
User Update Prompt: "${userChatInput}"

Provide a JSON object containing ONLY fields that the user explicitly wants to change. 
If a field is not mentioned, omit it completely. Do not guess.

Allowed optional keys: "title", "description", "price"
Example Response format: { "price": 45.00 }`;

  const responseText = await ctx.llm.generateText(extractionPrompt, {
    jsonMode: true,
    systemPrompt: 'You are a database update engine. Extract only explicit updates as valid JSON.'
  });

  let patches: Record<string, any> = {};
  try {
    patches = JSON.parse(responseText);
  } catch {
    return [{ text: "🤖 AI: I couldn't parse the requested changes. Please specify them clearly." }];
  }

  const allowedKeys = ['title', 'description', 'price'];
  const validKeys = Object.keys(patches).filter(
    (key) => allowedKeys.includes(key) && patches[key] !== undefined && patches[key] !== null && patches[key] !== ""
  );

  if (validKeys.length === 0) {
    return [{ text: "🤖 AI: I couldn't identify what specific changes you'd like to make to the listing." }];
  }

  const updatedTitle = patches.title ?? targetedItem.title;
  const updatedDesc = patches.description ?? targetedItem.description;
  const updatedPrice = patches.price !== undefined ? parseFloat(patches.price) : targetedItem.price;

  // 5. Re-generate Vector Embedding if Title or Description changed
  let vectorString: string | null = null;
  if (patches.title || patches.description) {
    const embedding = await ctx.llm.embedText(`${updatedTitle} (${targetedItem.productType}): ${updatedDesc}`);
    vectorString = JSON.stringify(embedding);
  }

  // 6. Execute Database Update
  if (vectorString) {
    console.log(`🔄 Updating Product ID ${numericTargetId} with new data and embedding.`);
    await ctx.prisma.$executeRaw`
      UPDATE "Product" 
      SET "title" = COALESCE(${patches.title ?? null}, "title"),
          "description" = COALESCE(${patches.description ?? null}, "description"),
          "price" = COALESCE(${updatedPrice}, "price"),
          "embedding" = ${vectorString}::vector
      WHERE "id" = ${numericTargetId};
    `;
  } else {
    await ctx.prisma.$executeRaw`
      UPDATE "Product" 
      SET "price" = COALESCE(${updatedPrice}, "price")
      WHERE "id" = ${numericTargetId};
    `;
  }

  // 7. Update Session Memory Anchor
  const updatedSession = await ctx.prisma.taskSession.update({
    where: { id: taskSession.id },
    data: {
      sessionAnchor: {
        ...anchor,
        TAG: targetedItem.tag,
        targetId: numericTargetId,
        productType: targetedItem.productType
      }
    }
  });
  Object.assign(taskSession, updatedSession); // Mutate reference

  // 8. Format Output
  const formatPatchList = validKeys.map(k => `• <b>${k}:</b> ${patches[k]}`).join('\n');

  return [{
    text: `🤖 AI: Successfully updated the listing for <b>${updatedTitle}</b> (<b>#${targetedItem.tag}</b>).\n\n<b>Applied modifications:</b>\n${formatPatchList}`,
    // Return the image so the user visually sees what they just edited!
    imagePath: targetedItem.images && targetedItem.images.length > 0 ? targetedItem.images[0] : undefined
  }];
}