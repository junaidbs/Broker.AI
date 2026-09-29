import { getNormalizedMarketplaceConstraints } from './helpers/getNormalizedMarketplaceConstraints';
import { ToolContext, ProcessResult } from './types';
import { TaskSession } from '../generated/prisma/client';

interface ProductDraft {
  title?: string | null;
  description?: string | null;
  price?: number | null;
  productType?: string | null;
  attributes?: Record<string, any>;
  tag?: string | null;
}

export async function processAndListProduct(
  ctx: ToolContext,
  userId:  number, // Accept number or string
  userChatInput: string,
  memoryContext: string,
  taskSession: TaskSession
): Promise<ProcessResult> {
  console.log("➡️ Action: Extracting constraints from normalized reference schema tables...");
  const constraints = await getNormalizedMarketplaceConstraints(ctx);

  // 1. Recover current draft state, anchor tag, and fixed product type
  const existingDraft: ProductDraft = (taskSession.draftData as ProductDraft) || {};
  const anchor = (taskSession.sessionAnchor as Record<string, any>) || {};
  const currentTag = anchor.TAG || existingDraft.tag || null;
  
  // Strictly enforce productType from the anchor/draft - no need for the LLM to guess
  const resolvedProductType = anchor.productType || existingDraft.productType || null;

  // 2. LLM Prompt: Delta Extraction & Intention to Confirm (Removed productType)
  const prompt = `You are a JSON state extraction engine for an e-commerce marketplace listing form.
Your task is to extract updates, additions, corrections, or confirmation signals from the user's latest message based on the ongoing draft.

--- CURRENT SAVED DRAFT STATE ---
${JSON.stringify(existingDraft, null, 2)}

--- STRICT TAXONOMY RULES ---
Product Type is fixed as: ${resolvedProductType || 'UNKNOWN'}
Attribute Guidelines:
${constraints.allowedAttributesContext}

--- INSTRUCTIONS ---
1. Extract any new or changed fields provided in CURRENT USER MESSAGE (title, description, price, attributes).
2. If the user provides a single missing attribute (e.g. "manual", "diesel", "12000"), extract ONLY that delta into the delta object.
3. Set "userConfirmedListing": true ONLY IF the user says "yes", "confirm", "publish", "looks good", or approves publishing. Otherwise false.
4. Set "isReset": true ONLY IF the user explicitly wants to discard the current draft and start over with a completely different item.

--- CURRENT USER MESSAGE ---
"${userChatInput}"

Respond ONLY with valid JSON:
{
  "isReset": boolean,
  "userConfirmedListing": boolean,
  "delta": {
    "title": string | null,
    "description": string | null,
    "price": number | null,
    "attributes": { ... key-value pairs of newly provided or corrected attributes ... }
  }
}`;

  const responseText = await ctx.llm.generateText(prompt, {
    jsonMode: true,
    systemPrompt: 'You extract listing data deltas strictly in JSON format.'
  });

  let parsed: { isReset?: boolean; userConfirmedListing?: boolean; delta?: ProductDraft } = {};
  try {
    parsed = JSON.parse(responseText);
  } catch {
    return {
      message: "I couldn't quite understand those details. Could you please provide the product information clearly?"
    };
  }

  const delta = parsed.delta || {};

  // 3. Handle Hard Reset (User changed their mind or switched product)
  let activeDraft: ProductDraft = parsed.isReset ? {} : { ...existingDraft };

  // 4. Merge Delta into Draft State (Inherit fixed productType)
  activeDraft.productType = resolvedProductType;

  if (delta.title) activeDraft.title = delta.title.trim();
  if (delta.description) activeDraft.description = delta.description.trim();
  if (delta.price !== undefined && delta.price !== null && !isNaN(Number(delta.price))) {
    activeDraft.price = Number(delta.price);
  }

  activeDraft.attributes = {
    ...(activeDraft.attributes || {}),
    ...(delta.attributes || {})
  };

  const isInvalidOrPlaceholder = (val: any) => {
    if (val === undefined || val === null) return true;
    if (typeof val === 'string') {
      const clean = val.trim().toLowerCase();
      return clean === '' || ['n/a', 'na', 'unknown', 'none', 'not specified', 'null', 'undefined'].includes(clean);
    }
    return false;
  };

  // 5. Ensure Product Type is known
  if (isInvalidOrPlaceholder(activeDraft.productType)) {
    // Persist any partial fields provided so far and mutate the reference
    const updatedSession = await ctx.prisma.taskSession.update({
      where: { id: taskSession.id },
      data: { draftData: activeDraft as any }
    });
    Object.assign(taskSession, updatedSession);

    return {
      message: `What kind of product would you like to list? (Allowed categories: ${constraints.validTypesList.join(', ')})`
    };
  }

  // 6. Attribute Validation & Rule-Enforced Normalization
  const expectedRules = await ctx.prisma.productAttributeRule.findMany({
    where: {
      productType: {
        name: activeDraft.productType!
      }
    }
  });

  const missingFields: string[] = [];

  if (isInvalidOrPlaceholder(activeDraft.title)) missingFields.push("title");
  if (isInvalidOrPlaceholder(activeDraft.description)) missingFields.push("description");
  if (activeDraft.price === undefined || activeDraft.price === null || isNaN(Number(activeDraft.price))) {
    missingFields.push("price");
  }

  expectedRules.forEach((rule: any) => {
    const rawVal = activeDraft.attributes?.[rule.attributeKey];

    if (isInvalidOrPlaceholder(rawVal)) {
      missingFields.push(rule.attributeKey);
      return;
    }

    // Auto-normalize and validate enum allowed values
    if (rule.allowedValues && rule.allowedValues.length > 0) {
      const normalizedValue = String(rawVal).trim().toUpperCase();
      const upperAllowedValues = rule.allowedValues.map((v: string) => v.toUpperCase());
      const matchIndex = upperAllowedValues.indexOf(normalizedValue);

      if (matchIndex !== -1) {
        activeDraft.attributes![rule.attributeKey] = rule.allowedValues[matchIndex];
      } else {
        missingFields.push(`${rule.attributeKey} (Must be one of:${rule.allowedValues.join(', ')})`);
      }
    }
  });

  // 7. Persist Updated Draft Back to TaskSession and mutate the reference
  const updatedSession = await ctx.prisma.taskSession.update({
    where: { id: taskSession.id },
    data: {
      draftData: activeDraft as any,
      sessionAnchor: {
        ...anchor,
        productType: activeDraft.productType,
        ...(activeDraft.title ? { title: activeDraft.title } : {})
      }
    }
  });
  Object.assign(taskSession, updatedSession);

  // 8. If required attributes are missing, prompt with remaining form
  if (missingFields.length > 0) {
    const formTemplate = missingFields.map(field => `${field}: `).join('\n');
    return {
      message: `I have updated your draft for this **${activeDraft.productType}**${currentTag ? `(Tag: #${currentTag})` : ''}.\n\nPlease provide the remaining missing details:\n\n\`\`\`text\n${formTemplate}\n\`\`\``
    };
  }

  // 9. Confirmation Gate: Review before publishing
  if (!parsed.userConfirmedListing) {
    const formattedAttributes = Object.entries(activeDraft.attributes || {})
      .map(([key, value]) => `• **${key}:** ${value}`)
      .join('\n');

    return {
      message: `Almost done! Please review your listing details before I publish:\n\n` +
        `• **Tag:** #${currentTag || 'Pending'}\n` +
        `• **Title:** ${activeDraft.title}\n` +
        `• **Price:** $${activeDraft.price}\n` +
        `• **Description:** ${activeDraft.description}\n` +
        `• **Type:** ${activeDraft.productType}\n\n` +
        `**Attributes:**\n${formattedAttributes}\n\n` +
        `Reply **"Yes"** to publish, or tell me what you'd like to change.`
    };
  }

  // 10. Finalize Mandatory Tag
  let finalTag = currentTag;
  if (!finalTag) {
    const prefix = activeDraft.productType ? activeDraft.productType.slice(0, 3).toUpperCase() : 'PRD';
    finalTag = `${prefix}-${Math.floor(1000 + Math.random() * 9000)}`;
  }

  // 11. Generate Vector Embedding & Save Product (CHANGED to $queryRaw for INT RETURNING)
  const embeddingText = `${activeDraft.title} (${activeDraft.productType}): ${activeDraft.description} Attributes: ${JSON.stringify(activeDraft.attributes)}`;
  const embeddingValues = await ctx.llm.embedText(embeddingText);
  const vectorString = JSON.stringify(embeddingValues);

  // Execute raw query and fetch the generated auto-increment id back
  const result = await ctx.prisma.$queryRaw<Array<{ id: number }>>`
    INSERT INTO "Product" ("tag", "title", "description", "price", "productType", "attributes", "embedding", "userId", "createdAt")
    VALUES (
      ${finalTag},
      ${activeDraft.title}, 
      ${activeDraft.description}, 
      ${parseFloat(String(activeDraft.price))}, 
      ${activeDraft.productType}, 
      ${JSON.stringify(activeDraft.attributes)}::jsonb, 
      ${vectorString}::vector, 
      ${Number(userId)}, 
      NOW()
    )
    RETURNING id
  `;
  
  const productId = result[0].id;

  // 12. Mark TaskSession as Completed and mutate the reference
  const completedSession = await ctx.prisma.taskSession.update({
    where: { id: taskSession.id },
    data: {
      status: 'COMPLETED',
      draftData: {},
      sessionAnchor: {
        ...anchor,
        TAG: finalTag,
        productType: activeDraft.productType,
        targetId: productId
      }
    }
  });
  Object.assign(taskSession, completedSession);

  return {
    message: `🎉 Successfully published your listing for **${activeDraft.title}** under Tag **#${finalTag}** at $${activeDraft.price}!`,
    productId
  };
}