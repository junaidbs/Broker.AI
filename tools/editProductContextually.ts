import { TaskSession } from '../generated/prisma/client';
import { BotMessage } from '../types';
import { ToolContext } from './types';

export async function editProductContextually(
  ctx: ToolContext,
  userId: string | number,
  userChatInput: string,
  lastInteractedProductId: string | null,
  taskSession: TaskSession
): Promise<BotMessage[]> {
  const anchor = (taskSession.sessionAnchor as Record<string, any>) || {};
  let targetId = lastInteractedProductId || anchor.targetId;

  if (!targetId && anchor.TAG) {
    try {
      const byTag = await ctx.prisma.product.findUnique({ where: { tag: String(anchor.TAG).toUpperCase() } });
      if (byTag) targetId = byTag.id;
    } catch {
      // ignore
    }
  }

  if (!targetId) {
    return [{
      text: '🤖 AI: I understand you want to change an item, but I am not sure which product you are referring to. Please provide the tag or product name.'
    }];
  }

  const numericTargetId = Number(targetId);
  if (Number.isNaN(numericTargetId)) {
    return [{ text: '🤖 AI: Invalid product ID format.' }];
  }

  const listings: any[] = await ctx.prisma.$queryRaw`
    SELECT "id", "title", "userId", "description", "price", "images", "tag", "productType", "attributes"
    FROM "Product"
    WHERE "id" = ${numericTargetId}
    LIMIT 1;
  `;

  if (listings.length === 0) {
    return [{ text: '🤖 AI: The product you are trying to edit no longer exists.' }];
  }

  const targetedItem = listings[0];

  if (Number(targetedItem.userId) !== Number(userId)) {
    return [{
      text: '❌ Access Denied: You cannot modify this item. This product belongs to another marketplace vendor account.'
    }];
  }

  const extractionPrompt = `You are a product database updater engine. Identify the updates requested by the user.
User Update Prompt: "${userChatInput}"

Return a JSON object with only the fields the user explicitly wants to change.
Allowed keys: "title", "description", "price", "attributes".
"attributes" should be an object of explicit key-value changes only.
If a field is not mentioned, omit it completely.
Examples:
{ "price": 45000 }
{ "attributes": { "fuel_type": "PETROL", "mileage": 60000 } }
Respond with valid JSON only.`;

  const responseText = await ctx.llm.generateText(extractionPrompt, {
    jsonMode: true,
    systemPrompt: 'You are a database update engine. Extract only explicit updates as valid JSON.'
  });

  let patches: Record<string, any> = {};
  try {
    const parsed = JSON.parse(responseText);
    patches = parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return [{ text: '🤖 AI: I could not parse the requested changes. Please specify them clearly.' }];
  }

  const allowedKeys = ['title', 'description', 'price', 'attributes'];
  const validKeys = Object.keys(patches).filter((key) => {
    if (!allowedKeys.includes(key)) return false;
    const value = patches[key];
    if (key === 'attributes') return value && typeof value === 'object' && Object.keys(value).length > 0;
    return value !== undefined && value !== null && String(value).trim() !== '';
  });

  if (validKeys.length === 0) {
    return [{ text: '🤖 AI: I could not identify what specific changes you would like to make to the listing.' }];
  }

  const currentAttributes = (targetedItem.attributes && typeof targetedItem.attributes === 'object') ? targetedItem.attributes : {};
  const attributePatch = patches.attributes && typeof patches.attributes === 'object' ? patches.attributes : {};
  const mergedAttributes = { ...currentAttributes, ...attributePatch };

  const updatedTitle = patches.title ?? targetedItem.title;
  const updatedDesc = patches.description ?? targetedItem.description;
  const updatedPrice = patches.price !== undefined && patches.price !== null && !Number.isNaN(Number(patches.price))
    ? Number(patches.price)
    : Number(targetedItem.price);

  const shouldRegenerateEmbedding = Boolean(patches.title || patches.description || Object.keys(attributePatch).length > 0);
  let vectorString: string | null = null;
  if (shouldRegenerateEmbedding) {
    const embedding = await ctx.llm.embedText(`${updatedTitle} (${targetedItem.productType}): ${updatedDesc} Attributes: ${JSON.stringify(mergedAttributes)}`);
    vectorString = JSON.stringify(embedding);
  }

  if (vectorString) {
    await ctx.prisma.$executeRaw`
      UPDATE "Product"
      SET "title" = COALESCE(${patches.title ?? null}, "title"),
          "description" = COALESCE(${patches.description ?? null}, "description"),
          "price" = COALESCE(${updatedPrice}, "price"),
          "attributes" = ${JSON.stringify(mergedAttributes)}::jsonb,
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
  Object.assign(taskSession, updatedSession);

  const patchSummary = validKeys.map((key) => {
    const value = key === 'attributes' ? JSON.stringify(attributePatch) : patches[key];
    return `• <b>${key}:</b> ${value}`;
  }).join('\n');

  return [{
    text: `🤖 AI: Successfully updated the listing for <b>${updatedTitle}</b> (<b>#${targetedItem.tag}</b>).\n\n<b>Applied modifications:</b>\n${patchSummary}`,
    imagePath: targetedItem.images && targetedItem.images.length > 0 ? targetedItem.images[0] : undefined
  }];
}