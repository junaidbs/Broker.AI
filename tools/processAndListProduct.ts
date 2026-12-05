import { getNormalizedMarketplaceConstraints } from './helpers/getNormalizedMarketplaceConstraints';
import { ToolContext } from './types';
import { TaskSession } from '../generated/prisma/client';
import { UnifiedMessagePayload } from '../marketplaceBot';
import { BotMessage } from '../types';
import { SessionAnchor } from './helpers/getSessionContext'; // Adjust import path if needed

interface ProductDraft {
  title?: string | null;
  description?: string | null;
  price?: number | null;
  productType?: string | null;
  attributes?: Record<string, any>;
  tag?: string | null;
  images?: string[]; // Added images to the draft interface
}

/**
 * Builds a concise summary of the current listing draft state for the Laya intent router.
 */
function buildListingChatSummary(
  draft: ProductDraft,
  tag: string | null,
  missingFields: string[],
  status: 'MISSING_TYPE' | 'COLLECTING_FIELDS' | 'AWAITING_CONFIRMATION' | 'PUBLISHED'
): string {
  const typeLabel = draft.productType || 'unknown category';
  const tagLabel = tag ? ` (#${tag})` : '';
  const titleLabel = draft.title ? ` "${draft.title}"` : '';

  if (status === 'MISSING_TYPE') {
    return `Draft in progress${tagLabel} | Waiting for user to specify product type`;
  }

  if (status === 'PUBLISHED') {
    return `Published listing for ${typeLabel}${titleLabel}${tagLabel} at $${draft.price}`;
  }

  if (status === 'AWAITING_CONFIRMATION') {
    return `Draft complete for ${typeLabel}${titleLabel}${tagLabel} at $${draft.price} | Awaiting user confirmation to publish`;
  }

  const cleanMissing = missingFields.map(f => f.split(' (')[0]);
  return `Draft in progress for ${typeLabel}${titleLabel}${tagLabel} | Missing fields: ${cleanMissing.join(', ')}`;
}

export async function processAndListProduct(
  ctx: ToolContext,
  userId: number, // Accept number or string
  payload: UnifiedMessagePayload,
  memoryContext: string,
  taskSession: TaskSession
): Promise<BotMessage[]> {
  console.log("➡ Action: Extracting constraints from normalized reference schema tables...");
  const constraints = await getNormalizedMarketplaceConstraints(ctx);

  // 1. Recover current draft state, anchor tag, and fixed product type
  const existingDraft: ProductDraft = (taskSession.draftData as ProductDraft) || {};
  const anchor = (taskSession.sessionAnchor as unknown as SessionAnchor) || {};
  const currentTag = anchor.TAG || existingDraft.tag || null;

  // Strictly enforce productType from the anchor/draft - no need for the LLM to guess
  const resolvedProductType = anchor.productType || existingDraft.productType || null;

  // 2. LLM Prompt: Delta Extraction & Intention to Confirm
  const prompt = `You are a JSON state extraction engine for an e-commerce marketplace listing form.
Your task is to extract updates, additions, corrections, or confirmation signals from the user's latest message based on the ongoing draft.

--- CURRENT SAVED DRAFT STATE ---
${JSON.stringify(existingDraft, null, 2)}

--- STRICT TAXONOMY RULES ---
Product Type is fixed as: ${resolvedProductType || 'UNKNOWN'}
Attribute Guidelines:
${constraints.allowedAttributesContext}

--- INSTRUCTIONS ---
1. STRICT EXTRACTION: Extract ONLY the fields explicitly mentioned in the CURRENT USER MESSAGE.
2. NO HALLUCINATION: DO NOT guess, infer, or assume any values. If the user says "Honda Civic", DO NOT assume the fuel type is petrol or the color is black. If it is not explicitly typed by the user in this exact message, DO NOT include it in the delta.
3. SINGLE UPDATES: If the user provides just one or two missing details (e.g., "manual", "12000"), map them to the correct fields and leave all other delta fields empty.
4. CONFIRMATION: Set "userConfirmedListing": true ONLY IF the user says "yes", "confirm", "publish", "looks good", or approves publishing. Otherwise false.
5. RESET: Set "isReset": true ONLY IF the user explicitly wants to discard the current draft and start over.

--- CURRENT USER MESSAGE ---
"${payload.userChat}"
Respond ONLY with valid JSON:
{
  "isReset": boolean,
  "userConfirmedListing": boolean,
  "delta": {
    "title": string | null,
    "description": string | null,
    "price": number | null,
    "attributes": { ... key-value pairs of EXPLICITLY mentioned attributes ONLY ... }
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
    return [{
      text: "I couldn't quite understand those details. Could you please provide the product information clearly?"
    }];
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

  // Add any new images from the payload and remove potential duplicates
  const currentImages = activeDraft.images || [];
  const incomingImages = payload.images || [];
  activeDraft.images = Array.from(new Set([...currentImages, ...incomingImages]));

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
    const chatSummary = buildListingChatSummary(activeDraft, currentTag, [], 'MISSING_TYPE');
    const updatedAnchor: SessionAnchor = {
      ...anchor,
      chatSummary
    };

    const updatedSession = await ctx.prisma.taskSession.update({
      where: { id: taskSession.id },
      data: {
        draftData: activeDraft as any,
        sessionAnchor: updatedAnchor as any
      }
    });
    Object.assign(taskSession, updatedSession);

    return [{
      text: `What kind of product would you like to list? (Allowed categories: ${constraints.validTypesList.join(', ')})`
    }];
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

  // Check for core missing fields, including images
  if (isInvalidOrPlaceholder(activeDraft.title)) missingFields.push("title");
  if (isInvalidOrPlaceholder(activeDraft.description)) missingFields.push("description");
  if (activeDraft.price === undefined || activeDraft.price === null || isNaN(Number(activeDraft.price))) {
    missingFields.push("price");
  }
  if (!activeDraft.images || activeDraft.images.length === 0) {
    missingFields.push("images (Please attach at least one photo of the product)");
  }

  expectedRules.forEach((rule: any) => {
    const rawVal = activeDraft.attributes?.[rule.attributeKey];

    if (isInvalidOrPlaceholder(rawVal)) {
      missingFields.push(rule.attributeKey);
      return;
    }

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

  // 7. Determine Draft Status & Persist Updated Draft + chatSummary Back to TaskSession
  const draftStage = missingFields.length > 0 ? 'COLLECTING_FIELDS' : 'AWAITING_CONFIRMATION';
  const draftChatSummary = buildListingChatSummary(activeDraft, currentTag, missingFields, draftStage);

  const updatedSession = await ctx.prisma.taskSession.update({
    where: { id: taskSession.id },
    data: {
      draftData: activeDraft as any,
      sessionAnchor: {
        ...anchor,
        productType: activeDraft.productType || undefined,
        chatSummary: draftChatSummary,
        ...(activeDraft.title ? { title: activeDraft.title } : {})
      } as any
    }
  });
  Object.assign(taskSession, updatedSession);

  // 8. If required attributes are missing, prompt with remaining form
  if (missingFields.length > 0) {
    const formTemplate = missingFields.map(field => `${field}: `).join('\n');
    
    return [
      { text: `I have updated your draft for this <b>${activeDraft.productType}</b>${currentTag ? ` (Tag: #${currentTag})` : ''}.` },
      { text: `Tap the text below to copy the template, fill in the missing details, and send it back:\n\n<pre>${formTemplate}</pre>` }
    ];
  }

  // 9. Confirmation Gate: Review before publishing (Now previews the image!)
  if (!parsed.userConfirmedListing) {
    const formattedAttributes = Object.entries(activeDraft.attributes || {})
      .map(([key, value]) => `• <b>${key}:</b> ${value}`)
      .join('\n');

    let productDetails = `🏷 <b>Tag:</b> #${currentTag || 'Pending'}\n`;
    productDetails += `💰 <b>Price:</b> $${activeDraft.price}\n`;
    productDetails += `📝 <b>Description:</b> ${activeDraft.description}\n`;
    productDetails += `🛡️ <b>Type:</b> ${activeDraft.productType}\n`;
    productDetails += `<b>Attributes:</b>\n${formattedAttributes}\n`;

    return [
      { text: `Almost done! Please review your listing details before I publish:` },
      { 
        text: productDetails,
        imagePath: activeDraft.images && activeDraft.images.length > 0 ? activeDraft.images[0] : undefined 
      },
      { text: `Reply <b>"Yes"</b> to publish, or tell me what you'd like to change.` }
    ];
  }

  // 10. Finalize Mandatory Tag
  let finalTag = currentTag;
  if (!finalTag) {
    const prefix = activeDraft.productType ? activeDraft.productType.slice(0, 3).toUpperCase() : 'PRD';
    finalTag = `${prefix}-${Math.floor(1000 + Math.random() * 9000)}`;
  }

  // 11. Generate Vector Embedding & Save Product
  const embeddingText = `${activeDraft.title} (${activeDraft.productType}): ${activeDraft.description} Attributes: ${JSON.stringify(activeDraft.attributes)}`;
  const embeddingValues = await ctx.llm.embedText(embeddingText);
  const vectorString = JSON.stringify(embeddingValues);

  const result = await ctx.prisma.$queryRaw<Array<{ id: number }>>`
    INSERT INTO "Product" ("tag", "title", "description", "price", "productType", "attributes", "images", "embedding", "userId", "createdAt")
    VALUES (
      ${finalTag},
      ${activeDraft.title}, 
      ${activeDraft.description}, 
      ${parseFloat(String(activeDraft.price))}, 
      ${activeDraft.productType}, 
      ${JSON.stringify(activeDraft.attributes)}::jsonb, 
      ${activeDraft.images}, 
      ${vectorString}::vector, 
      ${Number(userId)}, 
      NOW()
    )
    RETURNING id
  `;

  const productId = result[0].id;

  // 12. Mark TaskSession as Completed with Published chatSummary
  const publishedChatSummary = buildListingChatSummary(activeDraft, finalTag, [], 'PUBLISHED');

  const completedSession = await ctx.prisma.taskSession.update({
    where: { id: taskSession.id },
    data: {
      status: 'COMPLETED',
      draftData: {},
      sessionAnchor: {
        ...anchor,
        TAG: finalTag,
        productType: activeDraft.productType || undefined,
        targetId: productId,
        chatSummary: publishedChatSummary
      } as any
    }
  });
  Object.assign(taskSession, completedSession);

  return [{
    text: `🎉 Successfully published your listing for <b>${activeDraft.title}</b> under Tag <b>#${finalTag}</b> at $${activeDraft.price} (with ${activeDraft.images.length} photos)!`
  }];
}