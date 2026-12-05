import { TaskSession } from '../generated/prisma/client';
import { BotMessage } from '../types';
import { ToolContext } from './types';
import { SessionAnchor } from './helpers/getSessionContext'; // Adjust import path if needed

const INVALID_FILTER_KEYWORDS = new Set(['string', 'number', 'boolean', 'any', 'null', 'undefined', '']);

function normalizeAttributeKey(value: string): string {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

function normalizeProductTypeName(value: string | null | undefined): string | null {
  const cleaned = String(value ?? '').trim();
  if (!cleaned) return null;
  const synonyms: Record<string, string> = {
    vehicle: 'car',
    vehicles: 'car',
    auto: 'car',
    autos: 'car',
    automobile: 'car',
    automobiles: 'car',
    pc: 'laptop',
    pcs: 'laptop',
    macbook: 'laptop',
    macbooks: 'laptop',
  };

  const lower = cleaned.toLowerCase();
  return synonyms[lower] || lower;
}

function normalizeNumericFilterValue(rawValue: unknown): number | null {
  if (rawValue === null || rawValue === undefined || rawValue === '') return null;

  if (typeof rawValue === 'number' && Number.isFinite(rawValue)) return rawValue;

  const numericText = String(rawValue).trim().replace(/,/g, '').replace(/\s+/g, '');
  if (!numericText) return null;

  const compact = numericText.toLowerCase();
  const suffixes: Record<string, number> = { k: 1000, m: 1000000 };

  const suffixMatch = compact.match(/^([-+]?\d+(?:\.\d+)?)([kmb])$/i);
  if (suffixMatch) {
    const amount = Number(suffixMatch[1]);
    const multiplier = suffixes[suffixMatch[2].toLowerCase()] ?? 1;
    return amount * multiplier;
  }

  const parsed = Number(numericText);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseSearchFilterJson(raw: string): any {
  if (!raw || typeof raw !== 'string') return null;

  const trimmed = raw.trim();
  if (!trimmed) return null;

  const codeBlockMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  const cleanedText = codeBlockMatch ? codeBlockMatch[1] : trimmed;

  try {
    return JSON.parse(cleanedText);
  } catch {
    return null;
  }
}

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

/**
 * Builds a concise summary of the current search turn for the Laya intent router.
 */
function buildSearchChatSummary(
  productType: string | null,
  exactFilters: Record<string, string>,
  numericFilters: any[],
  sortInstruction: { field: string; isAttribute: boolean; order: 'ASC' | 'DESC' } | null,
  matchedProducts: any[]
): string {
  const parts: string[] = [
    `Searching for products of type ${productType || 'any'}`
  ];

  const filterList: string[] = [];
  for (const [k, v] of Object.entries(exactFilters)) {
    filterList.push(`${k}=${v}`);
  }
  for (const nf of numericFilters) {
    filterList.push(`${nf.field} ${nf.operator} ${nf.value}`);
  }
  if (filterList.length > 0) {
    parts.push(`Filters: ${filterList.join(', ')}`);
  }

  if (sortInstruction) {
    parts.push(`Sort: ${sortInstruction.field} ${sortInstruction.order}`);
  }

  if (matchedProducts.length > 0) {
    const topTags = matchedProducts
      .slice(0, 5)
      .map((p: any) => `#${p.tag}`)
      .join(', ');
    parts.push(`Found ${matchedProducts.length} match(es) (${topTags})`);
  } else {
    parts.push(`No matching products found`);
  }

  return parts.join(' | ');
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
  const anchor = (taskSession.sessionAnchor as unknown as SessionAnchor) || {};
  const existingDraft = (taskSession.draftData as Record<string, any>) || {};
  
  const activeProductType = anchor.productType || existingDraft.productType || null;
  const activeFilters = existingDraft.filters || {};
  const activeNumericFilters = existingDraft.numericFilters || [];

  // 2. Fetch Dynamic Product Types for Strict LLM Reference
  const availableProductTypes = await ctx.prisma.productType.findMany({
    select: { name: true, label: true }
  });
  const canonicalActiveProductType = activeProductType
    ? availableProductTypes.find((type) => normalizeProductTypeName(type.name) === normalizeProductTypeName(activeProductType))?.name || activeProductType
    : null;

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

  const parsedResponse = parseSearchFilterJson(filterResponseText);
  if (parsedResponse) {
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
  } else {
    console.warn('Failed to parse search filter JSON, defaulting to previous state:', filterResponseText);
    rawAttributeFilters = activeFilters || {};
    rawNumericFilters = Array.isArray(activeNumericFilters) ? activeNumericFilters : [];
  }

  // 4. Validate detected type with a fuzzy fallback check
  let detectedType: string | null = null;
  if (rawDetectedType) {
    const normalizedRaw = normalizeProductTypeName(rawDetectedType);
    const matched = availableProductTypes.find((t) => {
      const canonicalType = normalizeProductTypeName(t.name);
      const canonicalLabel = normalizeProductTypeName(t.label);
      return canonicalType === normalizedRaw || canonicalLabel?.includes(normalizedRaw ?? '') || t.name.toLowerCase() === rawDetectedType.toLowerCase();
    });
    detectedType = matched ? matched.name : null;
  }

  const resolvedProductType = detectedType || canonicalActiveProductType || null;

  // 4.5 Fetch Actual DB Rules for Strict Attribute Validation
  let validAttributeRules: any[] = [];
  if (resolvedProductType) {
    validAttributeRules = await ctx.prisma.productAttributeRule.findMany({
      where: { productType: { name: resolvedProductType } }
    });
  }

  const validKeysMap = new Map(validAttributeRules.map(r => [normalizeAttributeKey(r.attributeKey), r]));
  const canonicalAttributeLookup = new Map(
    validAttributeRules.map(rule => [normalizeAttributeKey(rule.attributeKey), rule.attributeKey])
  );

  const resolveAttributeName = (inputField: string): string | null => {
    const trimmed = String(inputField ?? '').trim();
    if (!trimmed) return null;

    const exactMatch = validKeysMap.get(normalizeAttributeKey(trimmed));
    if (exactMatch) return exactMatch.attributeKey;

    const normalized = normalizeAttributeKey(trimmed);
    return canonicalAttributeLookup.get(normalized) || null;
  };

  // 5. Strict Programmatic Sanitization of Exact Attribute Filters
  const finalFilters: Record<string, string> = {};

  for (const [key, value] of Object.entries(rawAttributeFilters)) {
    const sourceKey = String(key ?? '').trim();
    if (!sourceKey) continue;

    const canonicalKey = resolveAttributeName(sourceKey);
    const stringValue = String(value ?? '').trim();
    const lowerStringValue = stringValue.toLowerCase();
    const hasOperator = lowerStringValue.startsWith('>') || lowerStringValue.startsWith('<') || lowerStringValue.startsWith('=');

    if (INVALID_FILTER_KEYWORDS.has(lowerStringValue) || hasOperator) continue;
    if (sortInstruction && normalizeAttributeKey(sortInstruction.field) === normalizeAttributeKey(sourceKey)) continue;

    // Database schema validation
    if (resolvedProductType) {
      const rule = canonicalKey ? validKeysMap.get(normalizeAttributeKey(canonicalKey)) : validKeysMap.get(normalizeAttributeKey(sourceKey));

      // Drop if attribute doesn't exist for this product type
      if (!rule) continue;

      // Enforce data types and enums
      if (rule.dataType === 'enum' && Array.isArray(rule.allowedValues) && rule.allowedValues.length > 0) {
        const isValidEnum = rule.allowedValues.some((v: string) => String(v).toLowerCase() === lowerStringValue);
        if (!isValidEnum) continue;
      } else if (rule.dataType === 'number') {
        if (normalizeNumericFilterValue(stringValue) === null) continue;
      }
    }

    finalFilters[canonicalKey || sourceKey] = stringValue;
  }

  // 5.5 Sanitize Numeric Filters
  const finalNumericFilters: any[] = [];
  for (const nf of rawNumericFilters) {
    if (!nf || !nf.field || nf.value == null || !['<=', '>=', '=', '<', '>'].includes(nf.operator)) continue;

    const fieldName = String(nf.field).trim();
    const normalizedField = fieldName.toLowerCase();
    const parsedNumeric = normalizeNumericFilterValue(nf.value);
    if (parsedNumeric === null) continue;

    if (normalizedField === 'price') {
      finalNumericFilters.push({ ...nf, field: 'price', value: parsedNumeric });
      continue;
    }

    if (nf.isAttribute && resolvedProductType) {
      const canonicalField = resolveAttributeName(fieldName);
      const rule = canonicalField ? validKeysMap.get(normalizeAttributeKey(canonicalField)) : validKeysMap.get(normalizeAttributeKey(fieldName));
      if (!rule || rule.dataType !== 'number') {
        continue;
      }
      finalNumericFilters.push({ ...nf, field: canonicalField || fieldName, value: parsedNumeric });
      continue;
    }

    finalNumericFilters.push({ ...nf, field: fieldName, value: parsedNumeric });
  }
  rawNumericFilters = finalNumericFilters;

  // 6. Resolve Core Search Keyword (Embedding Anchor)
  const cleanNamePrompt = `You are a search query optimizer.
Extract ONLY the core product name, brand, or subject for vector embedding search. Discard conversational filler and prices.
Current Search Request: "${userQuery}"
Respond ONLY with the core search phrase:`;

  const cleanNameResponse = await ctx.llm.generateText(cleanNamePrompt, {
    systemPrompt: 'You isolate the target product subject.'
  });

  const targetSearchName = cleanNameResponse.trim() || userQuery;

  // 7. Generate Vector Embeddings
  const embeddingValues = await ctx.llm.embedText(targetSearchName);
  const vectorString = JSON.stringify(embeddingValues);

  // 8. Construct SQL Query
  let queryText = `
    SELECT "id", "tag", "title", "price", "description", "productType", "attributes", "images", "userId", "createdAt",
    1 - ("embedding" <=> $1::vector) AS similarity
    FROM "Product"
    WHERE "embedding" IS NOT NULL
  `;

  const queryParams: any[] = [vectorString];
  let paramIndex = 2;

  // Apply Type Filter
  if (resolvedProductType && constraints.validTypesList.some((type) => normalizeProductTypeName(type) === normalizeProductTypeName(resolvedProductType))) {
    const canonicalType = constraints.validTypesList.find((type) => normalizeProductTypeName(type) === normalizeProductTypeName(resolvedProductType));
    queryText += ` AND "productType" = $${paramIndex}`;
    queryParams.push(canonicalType ?? resolvedProductType);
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

      if (String(nf.field).toLowerCase() === 'price') {
        queryText += ` AND "price" ${nf.operator} $${paramIndex}`;
        queryParams.push(numericValue);
        paramIndex++;
      } else if (nf.isAttribute) {
        const sanitizedField = String(nf.field).replace(/[^a-zA-Z0-9_]/g, '');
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

  // 9. Execute Query
  const matchingProducts: any[] = await ctx.prisma.$queryRawUnsafe(queryText, ...queryParams);

  const relevantProducts = sortInstruction || rawNumericFilters.length > 0
    ? matchingProducts
    : matchingProducts.filter((p: any) => p.similarity >= 0.45);

  // 10. Build chatSummary & Persist Updated Session State
  const chatSummary = buildSearchChatSummary(
    resolvedProductType,
    finalFilters,
    rawNumericFilters,
    sortInstruction,
    relevantProducts
  );

  const updatedAnchor: SessionAnchor = {
    ...anchor,
    productType: resolvedProductType || undefined,
    chatSummary,
  };

  const updatedSession = await ctx.prisma.taskSession.update({
    where: { id: taskSession.id },
    data: {
      sessionAnchor: updatedAnchor as any,
      draftData: {
        ...existingDraft,
        productType: resolvedProductType,
        filters: finalFilters,
        numericFilters: rawNumericFilters
      }
    }
  });
  Object.assign(taskSession, updatedSession);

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