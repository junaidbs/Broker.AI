import { TaskSession } from '../generated/prisma/client';
import { ToolContext, SearchResult } from './types';

export async function searchProductsSemantically(
    ctx: ToolContext,
    userQuery: string,
    memoryContext: string,
  taskSession:TaskSession): Promise<SearchResult> {
  const { getNormalizedMarketplaceConstraints } = await import('./helpers/getNormalizedMarketplaceConstraints');
  const constraints = await getNormalizedMarketplaceConstraints(ctx);

  // 1. Extract Structured Search Filters & Sorting Criteria via LLM
  const filterExtractionPrompt = `You are an expert database search parser for an AI marketplace.
Analyze the user's current search request and conversation memory to construct database filters and sorting rules.

--- TAXONOMY CONSTRAINTS ---
Allowed product types: ${JSON.stringify(constraints.validTypesList)}
Allowed attributes keys per type: ${constraints.allowedAttributesContext}

--- CRITICAL INTENT ISOLATION RULES ---
1. SEPARATE LISTING INTENT FROM SEARCH INTENT:
   - If prior conversation/memory discusses LISTING, SELLING, or CREATING a product (e.g. mentions of "title:", "price:", "description:", "Successfully listed..."), IGNORE THAT DATA COMPLETELY.
   - NEVER transfer attributes, categories, or keywords from a previous product listing workflow into a buyer search.
2. CONTINUITY RULES:
   - ONLY carry over context if the user was already in an ongoing SEARCH session (e.g., "what about Dell?", "show cheaper options").
   - If the user starts an independent search (e.g., "find me a car"), treat it as brand new and discard prior context.

--- RULES FOR FILTERS & SORTING ---
1. "attributeFilters":
   - Use ONLY for discrete exact matches (e.g., {"fuel": "petrol", "brand": "Toyota", "ram": "16GB"}).
   - NEVER put comparative or superlative words ("maximum", "highest", "higher", "cheapest", "lowest", "lower", "best", "max", "min") or operators (">", "<", ">=") in attributeFilters.
   - If an attribute is being sorted by, it must NEVER appear in attributeFilters.
2. "sort":
   - If the user asks for "maximum", "highest", "higher", "most", or "best" for a numeric field, set field to that key, set isAttribute accordingly, and order to "DESC".
   - If the user asks for "minimum", "lowest", "lower", "least", or "cheapest", set order to "ASC".
   - Supported fields: "price" (isAttribute: false) or any numeric attribute like "mileage" (isAttribute: true).
   - If no ordering or ranking is requested, set "sort" to null.

--- FEW-SHOT EXAMPLES ---
Example 1:
Query: "i need a vehicle with milage higher"
Output:
{
  "detectedType": "Vehicle",
  "attributeFilters": {},
  "sort": { "field": "mileage", "isAttribute": true, "order": "DESC" }
}

Example 2:
Query: "show cheapest petrol cars"
Output:
{
  "detectedType": "Vehicle",
  "attributeFilters": { "fuel": "petrol" },
  "sort": { "field": "price", "isAttribute": false, "order": "ASC" }
}

Example 3:
Query: "red toyota car"
Output:
{
  "detectedType": "Vehicle",
  "attributeFilters": { "color": "red", "brand": "Toyota" },
  "sort": null
}

${memoryContext ? `--- SESSION CONTEXT MEMORY ---\n${memoryContext}\n` : ''}
Current Search Request: "${userQuery}"

Respond ONLY with a valid JSON object matching this schema:
{
  "detectedType": "string" | null,
  "attributeFilters": { "key": "exact_value" },
  "sort": {
    "field": "string",
    "isAttribute": boolean,
    "order": "ASC" | "DESC"
  } | null
}`;

  const filterResponseText = await ctx.llm.generateText(filterExtractionPrompt, {
    jsonMode: true,
    systemPrompt: 'You are an AI database search parser. You strictly isolate search queries from seller/listing workflows in memory and separate exact filters from sorting operations. Respond strictly in JSON format.'
  });

  let detectedType: string | null = null;
  let rawAttributeFilters: Record<string, any> = {};
  let sortInstruction: { field: string; isAttribute: boolean; order: 'ASC' | 'DESC' } | null = null;

  try {
    const parsedResponse = JSON.parse(filterResponseText);
    detectedType = parsedResponse.detectedType || null;
    rawAttributeFilters = parsedResponse.attributeFilters || {};

    if (parsedResponse.sort && parsedResponse.sort.field) {
      sortInstruction = {
        field: String(parsedResponse.sort.field).trim(),
        isAttribute: Boolean(parsedResponse.sort.isAttribute),
        order: parsedResponse.sort.order === 'ASC' ? 'ASC' : 'DESC'
      };
    }
  } catch (e) {
    console.warn('Failed to parse search filter JSON, defaulting to empty filters:', filterResponseText);
  }

  // 2. Strict Programmatic Sanitization of Attribute Filters
  const cleanedAttributeFilters: Record<string, string> = {};
  const invalidKeywords = [
    'string', 'number', 'boolean', 'any', 'null', 'undefined', '',
    'maximum', 'minimum', 'highest', 'lowest', 'more', 'less', 'high', 'low',
    'higher', 'lower', 'cheap', 'cheaper', 'expensive', 'best', 'top', 'max', 'min'
  ];

  for (const [key, value] of Object.entries(rawAttributeFilters)) {
    const stringValue = String(value).trim().toLowerCase();
    const hasOperator = stringValue.startsWith('>') || stringValue.startsWith('<') || stringValue.startsWith('=');

    // Skip if value is an invalid token, comparative keyword, or mathematical operator
    if (invalidKeywords.includes(stringValue) || hasOperator) {
      continue;
    }

    // Hard deduplication: if this field is already chosen as the sort column, do not use as exact filter
    if (sortInstruction && sortInstruction.field.toLowerCase() === key.toLowerCase()) {
      continue;
    }

    cleanedAttributeFilters[key] = String(value);
  }

  console.log(`🔍 Search Blueprint -> Type: [${detectedType}], Filters: ${JSON.stringify(cleanedAttributeFilters)}, Sort: ${JSON.stringify(sortInstruction)}`);

  // 3. Resolve Core Search Keyword (Embedding Anchor)
  const cleanNamePrompt = `You are a search query optimizer.
Extract ONLY the core product name, brand, or subject for vector embedding search.

--- RULES ---
1. Completely ignore any prior conversation if it involved LISTING or SELLING a product.
2. Only infer missing product context if the current query is an explicit continuation of a previous SEARCH.
3. Output only the plain product term. Do not add markdown or JSON.

${memoryContext ? `--- SESSION CONTEXT MEMORY ---\n${memoryContext}\n` : ''}
Current Search Request: "${userQuery}"

Respond ONLY with the core search phrase:`;

  const cleanNameResponse = await ctx.llm.generateText(cleanNamePrompt, {
    systemPrompt: 'You are a search query optimizer. Isolate the target product subject and discard seller listing data.'
  });

  const targetSearchName = cleanNameResponse.trim() || userQuery;

  // 4. Generate Vector Embeddings
  const embeddingValues = await ctx.llm.embedText(targetSearchName);
  const vectorString = JSON.stringify(embeddingValues);

  // 5. Construct SQL Query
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

  // Dynamic ORDER BY: sort on numeric attribute/price or vector distance
  if (sortInstruction) {
    if (sortInstruction.field.toLowerCase() === 'price') {
      queryText += ` ORDER BY "price" ${sortInstruction.order}`;
    } else if (sortInstruction.isAttribute) {
      // Strips units (e.g., 'kmpl', 'km', 'GB') and casts to numeric safely
      const sanitizedField = sortInstruction.field.replace(/[^a-zA-Z0-9_]/g, '');
      queryText += ` ORDER BY NULLIF(regexp_replace("attributes"->>'${sanitizedField}', '[^0-9.]', '', 'g'), '')::numeric ${sortInstruction.order} NULLS LAST`;
    } else {
      queryText += ` ORDER BY "embedding" <=> $1::vector ASC`;
    }
  } else {
    queryText += ` ORDER BY "embedding" <=> $1::vector ASC`;
  }

  queryText += ` LIMIT 10;`;

  // 6. Execute Query
  const matchingProducts: any[] = await ctx.prisma.$queryRawUnsafe(queryText, ...queryParams);

  // When sorting explicitly (e.g. by maximum mileage or lowest price), do not drop matches on semantic similarity cutoff
  const relevantProducts = sortInstruction
    ? matchingProducts
    : matchingProducts.filter((p: any) => p.similarity >= 0.50);

  if (relevantProducts.length === 0) {
    return {
      message: `🤖 AI: I couldn't find any marketplace items matching your request under [${detectedType || 'Global'}].`
    };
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
        reply += ` • ${key}: ${value}\n`;
      }
    }

    reply += `📝 **Description:** ${p.description}\n`;
    if (!sortInstruction) {
      reply += `🎯 **Confidence Match Score:** ${(p.similarity * 100).toFixed(1)}%\n`;
    }
    reply += `------------------------------------------\n`;
  });

  return { message: reply, foundProductId };
}