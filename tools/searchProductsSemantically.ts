import { ToolContext, SearchResult } from './types';

export async function searchProductsSemantically(ctx: ToolContext, userQuery: string, memoryContext: string): Promise<SearchResult> {
  const { getNormalizedMarketplaceConstraints } = await import('./helpers/getNormalizedMarketplaceConstraints');
  const constraints = await getNormalizedMarketplaceConstraints(ctx);

  const filterExtractionPrompt = `You are an expert database search parser for an AI marketplace.
Examine the current search request along with prior session memory to construct a database filter.

--- SESSION CONTEXT MEMORY ---
${memoryContext}

--- TAXONOMY CONSTRAINTS ---
Allowed product types: ${JSON.stringify(constraints.validTypesList)}
Allowed attributes keys per type: ${constraints.allowedAttributesContext}

--- IMPORTANT RULES ---
- Set "detectedType" to one of the allowed types. If the user refers back to a previously searched item type (e.g., "show me cheaper ones"), infer "detectedType" from context.
- Inside "attributeFilters", ONLY include explicit user constraints (e.g., "16GB", "petrol").
- DO NOT include placeholder strings like "string", "any", "null", or "number".

User Search Request: "${userQuery}"

Respond ONLY with a JSON object matching this schema layout:
{
  "detectedType": "string" | null,
  "attributeFilters": { "key": "value" } 
}`;

  const filterResponse = await ctx.ollama.chat({
    model: 'llama3.2',
    messages: [{ role: 'user', content: filterExtractionPrompt }],
    format: 'json'
  });

  const parsedResponse = JSON.parse(filterResponse.message.content);
  const detectedType = parsedResponse.detectedType;
  let rawAttributeFilters = parsedResponse.attributeFilters || {};

  const cleanedAttributeFilters: Record<string, string> = {};
  const invalidPlaceholders = ['string', 'number', 'boolean', 'any', 'null', 'undefined', ''];

  for (const [key, value] of Object.entries(rawAttributeFilters)) {
    const stringValue = String(value).trim().toLowerCase();
    if (!invalidPlaceholders.includes(stringValue)) {
      cleanedAttributeFilters[key] = String(value);
    }
  }

  console.log(`🔍 Search Blueprint -> Type: [${detectedType}], Cleaned Filters: ${JSON.stringify(cleanedAttributeFilters)}`);

  const cleanNamePrompt = `You are a search query optimizer.
Extract ONLY the core product name or keyword anchor for embedding search. 
If the user's request is a follow-up (e.g. "what about Dell?" or "show cheaper ones"), resolve the product subject using the conversation context.

--- SESSION CONTEXT MEMORY ---
${memoryContext}

Current User Request: "${userQuery}"

Respond ONLY with the isolated core product keyword/phrase. Do not include formatting or JSON.`;

  const cleanNameResponse = await ctx.ollama.chat({
    model: 'llama3.2',
    messages: [{ role: 'user', content: cleanNamePrompt }]
  });
  const targetSearchName = cleanNameResponse.message.content.trim();

  const embeddingResponse = await ctx.ollama.embeddings({
    model: 'mxbai-embed-large',
    prompt: targetSearchName
  });
  const vectorString = JSON.stringify(embeddingResponse.embedding);

  let queryText = `
    SELECT "id", "title", "price", "description", "productType", "attributes", "userId", "createdAt",
           1 - ("embedding" <=> $1::vector) AS similarity
    FROM "Product"
    WHERE "embedding" IS NOT NULL
  `;

  const queryParams: any[] = [vectorString];
  let paramIndex = 2;

  if (detectedType && constraints.validTypesList.includes(detectedType)) {
    queryText += ` AND "productType" = $${paramIndex}`;
    queryParams.push(detectedType);
    paramIndex++;
  }

  if (Object.keys(cleanedAttributeFilters).length > 0) {
    for (const [key, value] of Object.entries(cleanedAttributeFilters)) {
      queryText += ` AND "attributes"->>$${paramIndex} = $${paramIndex + 1}`;
      queryParams.push(key, value);
      paramIndex += 2;
    }
  }

  queryText += ` ORDER BY "embedding" <=> $1::vector ASC;`;

  const matchingProducts: any[] = await ctx.prisma.$queryRawUnsafe(queryText, ...queryParams);

  const STRICT_THRESHOLD = 0.50;
  const relevantProducts = matchingProducts.filter(p => p.similarity >= STRICT_THRESHOLD);

  if (relevantProducts.length === 0) {
    return { message: `🤖 AI: I couldn't find any marketplace items matching your request under [${detectedType || 'Global'}].` };
  }

  const foundProductId = relevantProducts[0].id;

  let reply = `🤖 AI: I found ${relevantProducts.length} match(es) for your request:\n\n`;
  relevantProducts.forEach((p: any, idx: number) => {
    reply += `📦 **Product #${idx + 1}: ${p.title}**\n`;
    reply += `🛡️ **Type:** ${p.productType}\n`;
    reply += `💰 **Price:** $${p.price}\n`;

    if (p.attributes && Object.keys(p.attributes).length > 0) {
      reply += `⚙️ **Properties:**\n`;
      for (const [key, value] of Object.entries(p.attributes)) {
        reply += `   • ${key}: ${value}\n`;
      }
    }

    reply += `📝 **Description:** ${p.description}\n`;
    reply += `🎯 **Confidence Match Score:** ${(p.similarity * 100).toFixed(1)}%\n`;
    reply += `------------------------------------------\n`;
  });

  return { message: reply, foundProductId };
}
