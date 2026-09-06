import { getNormalizedMarketplaceConstraints } from './helpers/getNormalizedMarketplaceConstraints';
import crypto from 'crypto';
import { ToolContext, ProcessResult } from './types';

export async function processAndListProduct(ctx: ToolContext, userId: string, userChatInput: string): Promise<ProcessResult> {
  console.log("➡️ Action: Extracting constraints from normalized reference schema tables...");
  const constraints = await getNormalizedMarketplaceConstraints(ctx);

  console.log("➡️ Action: Running rule-enforced AI extraction engine...");

  const prompt = `You are a detailed data extractor for a strict local marketplace. 
  Convert this user request into JSON. You MUST align your structural metrics directly to the strict reference rules provided below.

  --- STRICT MASTER TAXONOMY TAXES ---
  1. Permitted values for [productType]:
     ${JSON.stringify(constraints.validTypesList)}
     ⚠️ You MUST pick exactly one matching string from this list. Do not manufacture your own.

  2. Allowed keys inside the "attributes" data map based on your picked [productType]:
     ${constraints.allowedAttributesContext}
     ⚠️ Inside your "attributes" sub-JSON block, ONLY extract parameters that are explicitly whitelisted for that productType. Ignore any other properties.

  ⚠️ CRITICAL: DO NOT auto-populate, guess, or invent any values. If the user did not explicitly provide a title, description, price, or specific attribute, omit that key entirely from your JSON response.

  User Request Input: "${userChatInput}"
  
  Respond ONLY with a JSON object matching this schema format:
  {
    "title": "string",
    "description": "string",
    "price": number,
    "productType": "string",
    "attributes": { ... extract ONLY permitted attributes keys ... }
  }`;

  const response = await ctx.ollama.chat({
    model: 'llama3.2',
    messages: [{ role: 'user', content: prompt }],
    format: 'json'
  });

  const productData = JSON.parse(response.message.content);
  console.log("Ollama Extracted Structural Metadata:", productData);

  // 1. Check against Reference Table 1: Validate Product Type
  if (!productData.productType || !constraints.validTypesList.includes(productData.productType)) {
    return { message: `I couldn't determine a valid category for this item. Please clarify what kind of product you are trying to list.` };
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

  if (!productData.title) missingFields.push("title");
  if (!productData.description) missingFields.push("description");
  if (!productData.price) missingFields.push("price");

  const providedAttributes = Object.keys(productData.attributes || {});

  expectedRules.forEach((rule: any) => {
    if (!providedAttributes.includes(rule.attributeKey)) {
      missingFields.push(rule.attributeKey);
    }
  });

  // 4. Chat back if anything is missing
  if (missingFields.length > 0) {
    return {
      message: `I need a bit more information to list this ${productData.productType}. Could you please provide the following missing details: ${missingFields.join(', ')}?`
    };
  }

  // 5. Proceed with creation if everything is present
  const embeddingText = `${productData.title} (${productData.productType}): ${productData.description} Attributes: ${JSON.stringify(productData.attributes)}`;
  const embeddingResponse = await ctx.ollama.embeddings({ model: 'mxbai-embed-large', prompt: embeddingText });
  const vectorString = JSON.stringify(embeddingResponse.embedding);

  const productId = crypto.randomUUID();

  await ctx.prisma.$executeRaw`
    INSERT INTO "Product" ("id", "title", "description", "price", "productType", "attributes", "embedding", "userId", "createdAt")
    VALUES (
      ${productId}, 
      ${productData.title}, 
      ${productData.description}, 
      ${productData.price}, 
      ${productData.productType}, 
      ${JSON.stringify(productData.attributes)}::jsonb, 
      ${vectorString}::vector, 
      ${userId}, 
      NOW()
    )
  `;

  return { message: `🤖 AI: Successfully listed your "${productData.title}" under validated type: ${productData.productType}!`, productId };
}