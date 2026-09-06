import { getNormalizedMarketplaceConstraints } from './helpers/getNormalizedMarketplaceConstraints';
import crypto from 'crypto';
import { ToolContext, ProcessResult } from './types';

export async function processAndListProduct(
  ctx: ToolContext,
  userId: string,
  userChatInput: string,
  memoryContext: string
): Promise<ProcessResult> {
  console.log("➡️ Action: Extracting constraints from normalized reference schema tables...");
  const constraints = await getNormalizedMarketplaceConstraints(ctx);

  console.log("➡️ Action: Running rule-enforced AI extraction engine...");

  const prompt = `Convert the product information shared across the conversation into JSON. You MUST align your structural metrics directly to the strict reference rules provided below.

--- STRICT MASTER TAXONOMY RULES ---
1. Permitted values for [productType]:
   ${JSON.stringify(constraints.validTypesList)}
   ⚠️ You MUST pick exactly one matching string from this list. Do not manufacture your own.

2. Allowed keys inside the "attributes" data map based on your picked [productType]:
   ${constraints.allowedAttributesContext}
   ⚠️ Inside your "attributes" sub-JSON block, ONLY extract parameters that are explicitly whitelisted for that productType. Ignore any other properties.

⚠️ INSTRUCTIONS:
- Analyze both the **Previous Conversation / Memory** and the **Latest User Message**.
- Aggregate details provided across turns (e.g. if title/price were given previously, retain them).
- The Latest User Message takes priority if there are corrections or conflicts.
- DO NOT invent or guess values. If a field or attribute was never mentioned in either the conversation memory or the latest message, omit that key entirely.

${memoryContext ? `--- PREVIOUS CONVERSATION / MEMORY ---\n${memoryContext}\n` : ''}
--- LATEST USER MESSAGE ---
"${userChatInput}"

Respond ONLY with a valid JSON object matching this schema:
{
  "title": "string",
  "description": "string",
  "price": number,
  "productType": "string",
  "attributes": { ... extract ONLY permitted attributes keys ... }
}`;

  const responseText = await ctx.llm.generateText(prompt, {
    jsonMode: true,
    systemPrompt: 'You are a detailed data extractor for a strict local marketplace. Extract and aggregate product data strictly as JSON matching the given taxonomy across conversation history and current input.'
  });

  let productData: Record<string, any> = {};
  try {
    productData = JSON.parse(responseText);
  } catch {
    return {
      message: "🤖 AI: I couldn't parse the product details from your message. Please provide the product info clearly."
    };
  }

  console.log(`[${ctx.llm.provider.toUpperCase()}] Extracted Structural Metadata:`, productData);

  // 1. Check against Reference Table 1: Validate Product Type
  if (!productData.productType || !constraints.validTypesList.includes(productData.productType)) {
    return {
      message: `I couldn't determine a valid category for this item. Please clarify what kind of product you are trying to list.`
    };
  }

  // 2. Fetch allowed attributes from Reference Table 2
  const expectedRules = await ctx.prisma.productAttributeRule.findMany({
    where: {
      productType: {
        name: productData.productType
      }
    }
  });

  // 3. Identify Missing Fields (Core + Attributes)
  const missingFields: string[] = [];
  console.log(productData.title)
  console.log(!productData.title)
  if (!productData.title) missingFields.push("title");
  if (!productData.description) missingFields.push("description");
  if (productData.price === undefined || productData.price === null) missingFields.push("price");

  const providedAttributes = Object.keys(productData.attributes || {});

  expectedRules.forEach((rule: any) => {
    if (!providedAttributes.includes(rule.attributeKey)) {
      missingFields.push(rule.attributeKey);
    }
  });

  // 4. Prompt user if anything is missing
  if (missingFields.length > 0) {
    return {
      message: `I need a bit more information to list this ${productData.productType}. Could you please provide the following missing details: ${missingFields.join(', ')}?`
    };
  }

  // 5. Generate Vector Embeddings & Save
  const embeddingText = `${productData.title} (${productData.productType}): ${productData.description} Attributes: ${JSON.stringify(productData.attributes)}`;
  const embeddingValues = await ctx.llm.embedText(embeddingText);
  const vectorString = JSON.stringify(embeddingValues);

  const productId = crypto.randomUUID();

  await ctx.prisma.$executeRaw`
    INSERT INTO "Product" ("id", "title", "description", "price", "productType", "attributes", "embedding", "userId", "createdAt")
    VALUES (
      ${productId}, 
      ${productData.title}, 
      ${productData.description}, 
      ${parseFloat(productData.price)}, 
      ${productData.productType}, 
      ${JSON.stringify(productData.attributes)}::jsonb, 
      ${vectorString}::vector, 
      ${userId}, 
      NOW()
    )
  `;

  return {
    message: `🤖 AI: Successfully listed your "${productData.title}" under validated type: ${productData.productType}!`,
    productId
  };
}