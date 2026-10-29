import { TaskSession } from '../generated/prisma/client';
import { BotMessage } from '../types';
import { ToolContext } from './types';

/**
 * Escapes characters that break Telegram HTML parse mode.
 */
function escapeTelegramHtml(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export async function searchProductsSemantically(
    ctx: ToolContext,
    userQuery: string,
    memoryContext: string,
    taskSession: TaskSession
): Promise<BotMessage[]> {
  const { getNormalizedMarketplaceConstraints } = await import('./helpers/getNormalizedMarketplaceConstraints');
  const constraints = await getNormalizedMarketplaceConstraints(ctx);

  // 1. Recover Anchor & Draft State for Search Context
  const anchor = (taskSession.sessionAnchor as Record<string, any>) || {};
  const existingDraft = (taskSession.draftData as Record<string, any>) || {};
  
  const activeProductType = anchor.productType || existingDraft.productType || null;
  const activeFilters = existingDraft.filters || {};
  const activeNumericFilters = existingDraft.numericFilters || [];

  // 2. Fetch Dynamic Product Types for Strict LLM Reference
  const availableProductTypes = await ctx.prisma.productType.findMany({
    select: { name: true, label: true }
  });

  const formattedTypeReference = availableProductTypes.length > 0
    ? availableProductTypes.map(t => `- "${t.name}" (e.g., ${t.label})`).join('\n')
    : '- No preset product types registered. Return null.';

  const allowedTypesListEnum = availableProductTypes.length > 0
    ? availableProductTypes.map(t => `"${t.name}"`).join(' | ') + ' | null'
    : 'string | null';

  // 3. Extract Structured Search Filters & Sorting Criteria via LLM
  const filterExtractionPrompt = `You are an expert database search parser for an AI marketplace.
Analyze the user's current search request to construct database filters and sorting rules.

--- ACTIVE SEARCH STATE ---
Current Product Type: ${activeProductType || 'None'}
Current Exact Filters: ${JSON.stringify(activeFilters)}
Current Numeric Filters: ${JSON.stringify(activeNumericFilters)}

--- ALLOWED PRODUCT TYPES & ATTRIBUTES REFERENCE ---
Valid Types:
${formattedTypeReference}

Allowed Attributes per Type:
${constraints.allowedAttributesContext}

--- CRITICAL INTENT ISOLATION RULES ---
1. FILTER CONTINUITY:
- Combine the "Active Search State" filters with the new user request. Add, modify, or remove filters based on the user's instructions.
- Output the FINAL complete state for both attributeFilters and numericFilters.

--- RULES FOR FILTERS & SORTING ---
1. "detectedType":
- Map plurals/synonyms (e.g., "vehicle" to "CAR"). DO NOT invent categories.
2. "attributeFilters":
- Use ONLY for discrete exact text matches (e.g., {"fuel_type": "PETROL", "brand": "Toyota"}).
3. "numericFilters":
- Use for ranges, inequalities, or limits (e.g., "under 12k", "at least 16gb", "max 50000 miles").
- Convert shorthand numbers: "12k" -> 12000.
- Operators allowed: "<=", ">=", "<", ">", "=".
- Set "isAttribute" to true if it targets a dynamic attribute (e.g., "ram_gb", "mileage"). Set false if it targets the base "price" field.
- Example "under 12k": {"field": "price", "isAttribute": false, "operator": "<=", "value": 12000}
4. "sort":
- If user asks for "highest", "most", or "best" for a numeric field, order: "DESC".
- If user asks for "lowest", "cheapest", order: "ASC".

${memoryContext ? `--- SESSION CONTEXT MEMORY ---\n${memoryContext}\n` : ''}
Current Search Request: "${userQuery}"

Respond ONLY with a valid JSON object matching this schema:
{
  "detectedType": ${allowedTypesListEnum},
  "attributeFilters": { "key": "exact_value" },
  "numericFilters": [
    { "field": "string", "isAttribute": boolean, "operator": "<=" | ">=" | "=" | "<" | ">", "value": number }
  ],
  "sort": {
    "field": "string",
    "isAttribute": boolean,
    "order": "ASC" | "DESC"
  } | null
}`;

  const filterResponseText = await ctx.llm.generateText(filterExtractionPrompt, {
    jsonMode: true,
    systemPrompt: 'You are an AI database search parser. Map user constraints directly to allowed attributes and prices. Respond strictly in JSON format.'
  });

  let rawDetectedType: string | null = null;
  let rawAttributeFilters: Record<string, any> = {};
  let rawNumericFilters: any[] = [];
  let sortInstruction: { field: string; isAttribute: boolean; order: 'ASC' | 'DESC' } | null = null;

  try {
    const parsedResponse = JSON.parse(filterResponseText);
    
    rawDetectedType = parsedResponse.detectedType || null;
    rawAttributeFilters = parsedResponse.attributeFilters || {};
    rawNumericFilters = Array.isArray(parsedResponse.numericFilters) ? parsedResponse.numericFilters : [];

    if (parsedResponse.sort && parsedResponse.sort.field) {
      sortInstruction = {
        field: String(parsedResponse.sort.field).trim(),
        isAttribute: Boolean(parsedResponse.sort.isAttribute),
        order: parsedResponse.sort.order === 'ASC' ? 'ASC' : 'DESC'
      };
    }
  } catch (e) {
    console.warn('Failed to parse search filter JSON, defaulting to previous state:', filterResponseText);
    rawAttributeFilters = activeFilters;
    rawNumericFilters = activeNumericFilters;
  }

  // 4. Validate detected type with a fuzzy fallback check
  let detectedType: string | null = null;
  if (rawDetectedType) {
    const rawLower = rawDetectedType.toLowerCase();
    const synonyms: Record<string, string> = {
      'vehicle': 'car', 'auto': 'car', 'automobile': 'car',
      'pc': 'laptop', 'macbook': 'laptop'
    };
    const normalizedRaw = synonyms[rawLower] || rawLower;

    const matched = availableProductTypes.find(
      t => t.name.toLowerCase() === normalizedRaw ||
           t.label.toLowerCase().includes(normalizedRaw)
    );
    detectedType = matched ? matched.name : null;
  }

  const resolvedProductType = detectedType || activeProductType;

  // 4.5 Fetch Actual DB Rules for Strict Attribute Validation
  let validAttributeRules: any[] = [];
  if (resolvedProductType) {
    validAttributeRules = await ctx.prisma.productAttributeRule.findMany({
      where: { productType: { name: resolvedProductType } }
    });
  }
  const validKeysMap = new Map(validAttributeRules.map(r => [r.attributeKey.toLowerCase(), r]));

  // 5. Strict Programmatic Sanitization of Exact Attribute Filters
  const finalFilters: Record<string, string> = {};
  const invalidKeywords = ['string', 'number', 'boolean', 'any', 'null', 'undefined', ''];

  for (const [key, value] of Object.entries(rawAttributeFilters)) {
    const stringValue = String(value).trim();
    const lowerStringValue = stringValue.toLowerCase();
    const hasOperator = lowerStringValue.startsWith('>') || lowerStringValue.startsWith('<') || lowerStringValue.startsWith('=');

    if (invalidKeywords.includes(lowerStringValue) || hasOperator) continue;
    if (sortInstruction && sortInstruction.field.toLowerCase() === key.toLowerCase()) continue;

    // Database schema validation
    if (resolvedProductType) {
      const rule = validKeysMap.get(key.toLowerCase());
      
      // Drop if attribute doesn't exist for this product type
      if (!rule) continue; 
      
      // Enforce data types and enums
      if (rule.dataType === 'enum' && rule.allowedValues.length > 0) {
        const isValidEnum = rule.allowedValues.some((v: string) => v.toLowerCase() === lowerStringValue);
        if (!isValidEnum) continue;
      } else if (rule.dataType === 'number') {
        if (isNaN(Number(stringValue))) continue;
      }
    }

    finalFilters[key] = stringValue;
  }

  // 5.5 Sanitize Numeric Filters
  const finalNumericFilters = [];
  for (const nf of rawNumericFilters) {
    if (!nf.field || nf.value == null || !['<=', '>=', '=', '<', '>'].includes(nf.operator)) continue;
    
    if (nf.field.toLowerCase() === 'price') {
      finalNumericFilters.push(nf);
      continue;
    }

    if (nf.isAttribute && resolvedProductType) {
      const rule = validKeysMap.get(nf.field.toLowerCase());
      if (!rule || rule.dataType !== 'number') {
        continue;
      }
    }
    finalNumericFilters.push(nf);
  }
  rawNumericFilters = finalNumericFilters;

  console.log(`🔍 Search Blueprint -> Type: [${resolvedProductType || 'Global'}], Filters: ${JSON.stringify(finalFilters)}, Numerics: ${JSON.stringify(rawNumericFilters)}, Sort: ${JSON.stringify(sortInstruction)}`);

  // 6. Update TaskSession to persist combined search context for the next turn
  const updatedSession = await ctx.prisma.taskSession.update({
    where: { id: taskSession.id },
    data: {
      sessionAnchor: { ...anchor, productType: resolvedProductType },
      draftData: { 
        ...existingDraft, 
        productType: resolvedProductType, 
        filters: finalFilters,
        numericFilters: rawNumericFilters 
      }
    }
  });
  Object.assign(taskSession, updatedSession);

  // 7. Resolve Core Search Keyword (Embedding Anchor)
  const cleanNamePrompt = `You are a search query optimizer.
Extract ONLY the core product name, brand, or subject for vector embedding search. Discard conversational filler and prices.
Current Search Request: "${userQuery}"
Respond ONLY with the core search phrase:`;

  const cleanNameResponse = await ctx.llm.generateText(cleanNamePrompt, {
    systemPrompt: 'You isolate the target product subject.'
  });

  const targetSearchName = cleanNameResponse.trim() || userQuery;

  // 8. Generate Vector Embeddings
  const embeddingValues = await ctx.llm.embedText(targetSearchName);
  const vectorString = JSON.stringify(embeddingValues);

  // 9. Construct SQL Query
  let queryText = `
    SELECT "id", "tag", "title", "price", "description", "productType", "attributes", "images", "userId", "createdAt",
    1 - ("embedding" <=> $1::vector) AS similarity
    FROM "Product"
    WHERE "embedding" IS NOT NULL
  `;

  const queryParams: any[] = [vectorString];
  let paramIndex = 2;

  // Apply Type Filter
  if (resolvedProductType && constraints.validTypesList.includes(resolvedProductType)) {
    queryText += ` AND "productType" = $${paramIndex}`;
    queryParams.push(resolvedProductType);
    paramIndex++;
  }

  // Apply Exact Match Filters
  if (Object.keys(finalFilters).length > 0) {
    for (const [key, value] of Object.entries(finalFilters)) {
      queryText += ` AND "attributes"->>$${paramIndex} = $${paramIndex + 1}`;
      queryParams.push(key, value);
      paramIndex += 2;
    }
  }

  // Apply Numeric Filters
  if (rawNumericFilters.length > 0) {
    for (const nf of rawNumericFilters) {
      const numericValue = Number(nf.value);
      if (isNaN(numericValue)) continue;

      if (nf.field.toLowerCase() === 'price') {
        queryText += ` AND "price" ${nf.operator} $${paramIndex}`;
        queryParams.push(numericValue);
        paramIndex++;
      } else if (nf.isAttribute) {
        const sanitizedField = nf.field.replace(/[^a-zA-Z0-9_]/g, '');
        queryText += ` AND NULLIF(regexp_replace("attributes"->>'${sanitizedField}', '[^0-9.]', '', 'g'), '')::numeric ${nf.operator} $${paramIndex}`;
        queryParams.push(numericValue);
        paramIndex++;
      }
    }
  }

  // Dynamic ORDER BY
  if (sortInstruction) {
    if (sortInstruction.field.toLowerCase() === 'price') {
      queryText += ` ORDER BY "price" ${sortInstruction.order}`;
    } else if (sortInstruction.isAttribute) {
      const sanitizedField = sortInstruction.field.replace(/[^a-zA-Z0-9_]/g, '');
      queryText += ` ORDER BY NULLIF(regexp_replace("attributes"->>'${sanitizedField}', '[^0-9.]', '', 'g'), '')::numeric ${sortInstruction.order} NULLS LAST`;
    } else {
      queryText += ` ORDER BY "embedding" <=> $1::vector ASC`;
    }
  } else {
    queryText += ` ORDER BY "embedding" <=> $1::vector ASC`;
  }

  queryText += ` LIMIT 10;`;

  // 10. Execute Query
  const matchingProducts: any[] = await ctx.prisma.$queryRawUnsafe(queryText, ...queryParams);

  const relevantProducts = sortInstruction || rawNumericFilters.length > 0
    ? matchingProducts
    : matchingProducts.filter((p: any) => p.similarity >= 0.45);

  // 11. Format Applied Filters for Telegram (using <b>, <code>, escaped operators)
  const appliedFiltersSummary: string[] = [];
  if (resolvedProductType) {
    appliedFiltersSummary.push(`Category: <b>${escapeTelegramHtml(resolvedProductType)}</b>`);
  }
  
  for (const [k, v] of Object.entries(finalFilters)) {
    appliedFiltersSummary.push(`${escapeTelegramHtml(k)}: <b>${escapeTelegramHtml(v)}</b>`);
  }
  
  for (const nf of rawNumericFilters) {
    appliedFiltersSummary.push(`${escapeTelegramHtml(nf.field)} ${escapeTelegramHtml(nf.operator)} ${escapeTelegramHtml(nf.value)}`);
  }
  
  if (sortInstruction) {
    appliedFiltersSummary.push(`Sort: <b>${escapeTelegramHtml(sortInstruction.field)} (${escapeTelegramHtml(sortInstruction.order)})</b>`);
  }

  const filterFeedbackText = appliedFiltersSummary.length > 0 
    ? `\n\n🔍 <b>Applied Filters:</b>\n${appliedFiltersSummary.map(f => `• ${f}`).join('\n')}`
    : '';

  // 12. Build the Final Reply Array (BotMessage[])
  const messages: BotMessage[] = [];

  if (relevantProducts.length === 0) {
    messages.push({
      text: `🤖 <b>AI:</b> I couldn't find any marketplace items matching your request.${filterFeedbackText}`
    });
    return messages;
  }

  // 12a. Push the Intro Message
  messages.push({
    text: `🤖 <b>AI:</b> I found <b>${relevantProducts.length}</b> match(es) for your request:${filterFeedbackText}`
  });

  // 12b. Push each product as an individual Telegram-safe message
  relevantProducts.forEach((p: any, idx: number) => {
    let details = `📦 <b>Product #${idx + 1}: ${escapeTelegramHtml(p.title)}</b>\n`;
    details += `🏷️ <b>Tag:</b> <code>#${escapeTelegramHtml(p.tag)}</code>\n`;
    details += `🛡️ <b>Type:</b> ${escapeTelegramHtml(p.productType)}\n`;
    details += `💰 <b>Price:</b> $${escapeTelegramHtml(p.price)}\n`;

    if (p.attributes && Object.keys(p.attributes).length > 0) {
      details += `⚙️ <b>Properties:</b>\n`;
      for (const [key, value] of Object.entries(p.attributes)) {
        details += `  • <b>${escapeTelegramHtml(key)}:</b> ${escapeTelegramHtml(value)}\n`;
      }
    }

    if (p.description) {
      details += `📝 <b>Description:</b> ${escapeTelegramHtml(p.description)}\n`;
    }

    if (!sortInstruction && rawNumericFilters.length === 0 && typeof p.similarity === 'number') {
      const matchScore = (p.similarity * 100).toFixed(1);
      details += `🎯 <b>Match Score:</b> ${matchScore}%\n`;
    }

    messages.push({
      text: details.trim(),
      imagePath: p.images && p.images.length > 0 ? p.images[0] : undefined
    });
  });

  // 12c. Push the Outro Tip Message
  if (relevantProducts.length > 0) {
    messages.push({
      text: `💡 <b>Tip:</b> Reply with a product's Tag (e.g. <code>#${escapeTelegramHtml(relevantProducts[0].tag)}</code>) to ask questions or view details!`
    });
  }

  return messages;
}