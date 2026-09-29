import { getNormalizedMarketplaceConstraints } from './helpers/getNormalizedMarketplaceConstraints';
import crypto from 'crypto';
import { ToolContext, ProcessResult } from './types';
import { TaskSession } from '../generated/prisma/client';

export async function processAndListProduct(
  ctx: ToolContext,
  userId: string,
  userChatInput: string,
  memoryContext: string,
  taskSession:TaskSession 
): Promise<ProcessResult> {
  console.log("➡️ Action: Extracting constraints from normalized reference schema tables...");
  const constraints = await getNormalizedMarketplaceConstraints(ctx);

  console.log("➡️ Action: Running rule-enforced AI extraction engine...");

  // 🔥 Notice: The string slicing hack is gone! TaskSessions guarantee a clean context automatically.

  const prompt = `You are a JSON state manager for a product marketplace. Your job is to construct a complete product JSON object by merging the user's latest message with the facts already established in the conversation.

--- STRICT MASTER TAXONOMY RULES ---
1. Permitted values for [productType]:
   ${JSON.stringify(constraints.validTypesList)}
   ⚠️ You MUST pick exactly one matching string from this list. If not determinable, set to null. Do NOT manufacture categories.

2. Attribute Extraction Rules:
   ${constraints.allowedAttributesContext}
   ⚠️ CRITICAL ATTRIBUTE INSTRUCTIONS:
   - ONLY include keys explicitly permitted for the chosen [productType].
   - If an attribute includes a "promptInstruction", you MUST follow it precisely.
   - If an attribute includes "allowedValues", your extracted value MUST be an exact, case-sensitive match from that array. Do not deviate.

--- STATE MERGING RULES (CRITICAL) ---
1. RECOVER OLD STATE: Read the PREVIOUS ONGOING DRAFT MEMORY. Identify the title, description, price, productType, and attributes the user already provided.
2. EXTRACT NEW STATE: Read the CURRENT USER MESSAGE to find new answers or missing fields.
3. CONTEXT SWITCH (HARD RESET): If the CURRENT USER MESSAGE introduces a completely different product or indicates a change of mind (e.g., switching from listing a car to a camera, or starting over with a different vehicle), YOU MUST DISCARD the previous state entirely. Start fresh using ONLY the new message. Do not carry over old titles, prices, or attributes.
4. MERGE (NO AMNESIA): If the context has NOT switched, combine the old state with the new state. If the user only answers a single missing field, YOU MUST OUTPUT the previously established fields in your JSON. Do not drop them!
5. FIX TYPOS & CASING: If an attribute has "allowedValues", intelligently map the user's typos or lowercase inputs to the EXACT uppercase value in the allowed list.
6. CONFIRMATION FLAG: Set "userConfirmedListing" to true ONLY IF all required fields are present AND the user has explicitly approved the final summary. Otherwise, false.

${memoryContext ? `--- PREVIOUS ONGOING DRAFT MEMORY ---\n${memoryContext}\n` : ''}
--- CURRENT USER MESSAGE ---
"${userChatInput}"

Respond ONLY with a valid JSON object matching this schema:
{
  "title": string | null,
  "description": string | null,
  "price": number | null,
  "productType": string | null,
  "attributes": { ... extract ONLY explicitly stated, permitted attributes for THIS item ... },
  "userConfirmedListing": boolean
}`;

  const responseText = await ctx.llm.generateText(prompt, {
    jsonMode: true,
    systemPrompt: 'You are a JSON state merging engine. You intelligently combine facts from the conversation history with the latest user input to maintain a persistent product draft without losing previous fields.'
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

  const isInvalidOrPlaceholder = (val: any) => {
    if (val === undefined || val === null) return true;
    if (typeof val === 'string') {
      const clean = val.trim().toLowerCase();
      return clean === '' || ['n/a', 'na', 'unknown', 'none', 'not specified', 'null', 'undefined'].includes(clean);
    }
    return false;
  };

  // 1. Check against Reference Table 1: Validate Product Type
  if (isInvalidOrPlaceholder(productData.productType) || !constraints.validTypesList.includes(productData.productType)) {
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

  // 3. Identify Missing Fields & Auto-Fix Allowed Values
  const missingFields: string[] = [];

  if (isInvalidOrPlaceholder(productData.title)) missingFields.push("title");
  if (isInvalidOrPlaceholder(productData.description)) missingFields.push("description");
  if (productData.price === undefined || productData.price === null || isNaN(Number(productData.price))) {
    missingFields.push("price");
  }

  const attributes = productData.attributes || {};

  expectedRules.forEach((rule: any) => {
    const value = attributes[rule.attributeKey];

    if (isInvalidOrPlaceholder(value)) {
      missingFields.push(rule.attributeKey);
      return;
    }

    if (rule.allowedValues && rule.allowedValues.length > 0) {
      const normalizedValue = String(value).trim().toUpperCase();
      const upperAllowedValues = rule.allowedValues.map((v: string) => v.toUpperCase());

      const matchIndex = upperAllowedValues.indexOf(normalizedValue);

      if (matchIndex !== -1) {
        productData.attributes[rule.attributeKey] = rule.allowedValues[matchIndex];
      } else {
        missingFields.push(`${rule.attributeKey} (Must be exactly one of: ${rule.allowedValues.join(', ')})`);
      }
    }
  });

  // 4. Prompt user if anything is missing with a copy-pasteable form template
  if (missingFields.length > 0) {
    const formTemplate = missingFields.map(field => `${field}: `).join('\n');

    return {
      message: `I need a bit more information to list this ${productData.productType}.\n\nYou can copy the form below, fill in your details, and reply with it:\n\n\`\`\`text\n${formTemplate}\n\`\`\``
    };
  }

  // 5. CONFIRMATION GATE: All fields are present, but user hasn't approved yet.
  if (!productData.userConfirmedListing) {
    // Format the attributes nicely for the summary
    const formattedAttributes = Object.entries(productData.attributes)
      .map(([key, value]) => `**${key}:** ${value}`)
      .join('\n');

    return {
      message: `Almost done! Please review your listing details before I publish it:\n\n**Title:** ${productData.title}\n**Price:** $${productData.price}\n**Description:** ${productData.description}\n**Type:** ${productData.productType}\n\n**Attributes:**\n${formattedAttributes}\n\nReply **"Yes"** to publish, or let me know if you want to change anything.`
    };
  }

  // 6. Generate Vector Embeddings & Save (Executes only if missingFields is 0 AND userConfirmedListing is true)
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
    message: `🤖 AI: Successfully published your "${productData.title}"!`,
    productId
  };
}

//extract proper attributes by comparing productAttribute table use daraft data from session aware  ,  if any missing  prompt user back, save extracted attribute back to  dataDraft back to sessionTask ,  if everythig inputed saveproduct, productTag is mandatory