import { ToolContext, EditResult } from './types';

export async function editProductContextually(ctx: ToolContext, userId: string, userChatInput: string, lastInteractedProductId: string | null): Promise<EditResult> {
  if (!lastInteractedProductId) {
    return { message: "🤖 AI: I understand you want to change an item, but I'm not sure which product you are referring to. Could you search for it or specify its name?" };
  }

  const listings: any[] = await ctx.prisma.$queryRaw`
    SELECT "id", "title", "userId", "description" FROM "Product" WHERE "id" = ${lastInteractedProductId} LIMIT 1;
  `;

  if (listings.length === 0) {
    return { message: "🤖 AI: The product you are trying to edit no longer exists.", newLastInteractedProductId: null };
  }

  const targetedItem = listings[0];

  if (targetedItem.userId !== userId) {
    return { message: `❌ Access Denied: You cannot modify this item. This product belongs to another marketplace vendor account.` };
  }

  const extractionPrompt = `You are a product database updater engine. Identify updates requested by the user.
  User Update Prompt: "${userChatInput}"
  
  Provide a JSON object containing ONLY fields that the user explicitly wants to change. 
  If a field is not mentioned, omit it completely. Do not guess.
  
  Allowed optional keys: "title", "description", "price"
  Example Response format: { "price": 45.00 }`;

  const response = await ctx.ollama.chat({ model: 'llama3.2', messages: [{ role: 'user', content: extractionPrompt }], format: 'json' });
  const patches = JSON.parse(response.message.content);

  if (Object.keys(patches).length === 0) {
    return { message: "🤖 AI: I couldn't identify what specific changes you'd like to make to the listing." };
  }

  let updatedTitle = patches.title ?? targetedItem.title;
  let updatedDesc = patches.description ?? targetedItem.description;
  let updatedPrice = patches.price ? parseFloat(patches.price) : undefined;

  let vectorString: string | null = null;
  if (patches.title || patches.description) {
    const embeddingResponse = await ctx.ollama.embeddings({ model: 'mxbai-embed-large', prompt: `${updatedTitle}: ${updatedDesc}` });
    vectorString = JSON.stringify(embeddingResponse.embedding);
  }

  if (vectorString) {
    console.log(`🔄 Updating Product ID ${lastInteractedProductId} with new title ${patches.title}, description ${patches.description}, price ${patches.price}, and embedding.`);
    await ctx.prisma.$executeRaw`
      UPDATE "Product" 
      SET "title" = COALESCE(${patches.title}, "title"),
          "description" = COALESCE(${patches.description}, "description"),
          "price" = COALESCE(${updatedPrice}, "price")
          "embedding" = ${vectorString}::vector
      WHERE "id" = ${lastInteractedProductId};
    `;
  } else {
    await ctx.prisma.$executeRaw`
      UPDATE "Product" 
      SET "price" = COALESCE(${updatedPrice}, "price")
      WHERE "id" = ${lastInteractedProductId};
    `;
  }

  return { message: `🤖 AI: Successfully updated the listing for "${updatedTitle}". applied modifications: ${JSON.stringify(patches)}` };
}
