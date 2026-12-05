import { PrismaClient, TaskSession, Prisma } from '../../generated/prisma/client';
import { BotMessage } from '../../types';
import { ToolContext } from '../types';
import { retrieveSessionContext } from './retrieveSessionContext';

export interface SessionAnchor {
  productType?: string;
  TAG?: string;
  intent?: string;
  pendingClarification?: 'DUPLICATE_ADD' | null;
}

export interface SessionResolution {
  taskSession: TaskSession;
  memoryContext: string;
  intent: 'ADD_PRODUCT' | 'EDIT_PRODUCT' | 'SEARCH_PRODUCTS' | 'PRODUCT_FOLLOWUP' | 'GENERAL_CHAT';
  productTag: string | null;
  clarificationMessage?: string;
}

// 1. Strict Regex: Only matches legitimate tags like "VEH-1024" or "#PRD-8421"
function extractTagFromText(input: string): string | null {
  const match = input.match(/#?([A-Z]{2,5}-\d{3,5})\b/i);
  return match ? match[1].toUpperCase() : null;
}

// 2. Helper to mint a unique product tag
async function generateUniqueTag(prisma: PrismaClient, productType?: string): Promise<string> {
  const cleanType = (productType || '').replace(/[^a-zA-Z]/g, '');
  const prefix = cleanType.length >= 3 ? cleanType.slice(0, 3).toUpperCase() : 'PRD';
  let tag = '';
  let exists = true;

  while (exists) {
    const randomCode = Math.floor(1000 + Math.random() * 9000);
    tag = `${prefix}-${randomCode}`;
    const productCheck = await prisma.product.findUnique({ where: { tag } });
    if (!productCheck) exists = false;
  }
  return tag;
}

export async function getSessionContext(
  ctx: ToolContext,
  userId: number, // Accept number or string
  userChatInput: string
): Promise<SessionResolution> {
  const cleanInput = userChatInput.trim().toLowerCase();

  // A. Fetch the latest OPEN task session for the user
  const activeSession = await ctx.prisma.taskSession.findFirst({
    where: { userId, status: 'OPEN' },
    orderBy: { createdAt: 'desc' }
  });

  const activeAnchor = (activeSession?.sessionAnchor as SessionAnchor) || {};
  const activeTag = activeAnchor.TAG || null;
  const activeProductType = activeAnchor.productType || null;
  const activeIntent = activeAnchor.intent || null;

  // -------------------------------------------------------------------------
  // B. RESOLVE PENDING CLARIFICATION (Breaking the Loop)
  // -------------------------------------------------------------------------
  if (activeSession && activeAnchor.pendingClarification === 'DUPLICATE_ADD') {
    const isContinue = ['continue', 'yes', 'keep', 'edit', 'stay', 'already given'].some(w => cleanInput.includes(w));
    const isRestart = ['start fresh', 'start new', 'new', 'abandon', 'reset', 'restart'].some(w => cleanInput.includes(w));

    if (isRestart) {
      await ctx.prisma.taskSession.update({
        where: { id: activeSession.id },
        data: { status: 'ABANDONED' }
      });

      const newTag = await generateUniqueTag(ctx.prisma, activeProductType || undefined);
      const newSession = await ctx.prisma.taskSession.create({
        data: {
          userId,
          status: 'OPEN',
          sessionAnchor: { intent: 'ADD_PRODUCT', productType: activeProductType, TAG: newTag },
          draftData: { tag: newTag, productType: activeProductType }
        }
      });

      return {
        taskSession: newSession,
        memoryContext: '',
        intent: 'ADD_PRODUCT',
        productTag: newTag
      };
    }

    if (isContinue) {
      const updated = await ctx.prisma.taskSession.update({
        where: { id: activeSession.id },
        data: {
          sessionAnchor: { ...activeAnchor, pendingClarification: null }
        }
      });

      const draftContext = updated.draftData && Object.keys(updated.draftData).length > 0
        ? `[CURRENT DRAFT DATA]\n${JSON.stringify(updated.draftData, null, 2)}\n`
        : '';

      return {
        taskSession: updated,
        memoryContext: draftContext,
        intent: 'ADD_PRODUCT',
        productTag: activeTag
      };
    }
  }

  // C. Fetch recent conversational dialogue (last 3 turns only)
  let recentDialogue = '';
  if (activeSession) {
    const recentTurns = await ctx.prisma.sessionMessage.findMany({
      where: { taskSessionId: activeSession.id },
      orderBy: { id: 'desc' },
      take: 3
    });
    recentDialogue = recentTurns
      .reverse()
      .map(m => `${m.role.toUpperCase()}: ${m.content}`)
      .join('\n');
  }

  // D. Deterministic tag identification
  const regexExtractedTag = extractTagFromText(userChatInput);

  // -------------------------------------------------------------------------
  // E. FETCH DYNAMIC PRODUCT TYPES FOR CLASSIFIER REFERENCE
  // -------------------------------------------------------------------------
  const availableProductTypes = await ctx.prisma.productType.findMany({
    select: { name: true, label: true }
  });

  const formattedTypeReference = availableProductTypes.length > 0
    ? availableProductTypes.map(t => `- "${t.name}" (${t.label})`).join('\n')
    : '- No preset product types registered. Return null.';

  const allowedTypesListEnum = availableProductTypes.length > 0
    ? availableProductTypes.map(t => `"${t.name}"`).join(' | ') + ' | null'
    : 'string | null';

  // -------------------------------------------------------------------------
  // F. STAGE 1: ISOLATED INTENT ROUTER
  // -------------------------------------------------------------------------
  // Inject active draft context to prevent LLM from treating data-fills as new listings
  const activeDraftContext = activeIntent === 'ADD_PRODUCT' 
    ? `\n\nACTIVE STATE: The user CURRENTLY HAS AN OPEN DRAFT for a ${activeProductType || 'product'}. Treat incoming product details as UPDATE_DRAFT.`
    : '';

  const routerPrompt = `You are a high-accuracy marketplace intent classifier.

DIALOGUE STATE:
- Recent Dialogue (for context only):
${recentDialogue || 'None'}${activeDraftContext}

USER MESSAGE: "${userChatInput}"

ALLOWED PRODUCT TYPES REFERENCE (Map user input strictly to the exact "name"):
${formattedTypeReference}

CLASSIFICATION TAXONOMY:
1. "GENERAL_CHAT":
   - Greetings alone (e.g., "hi", "hello", "hey", "how are you", "good morning"), thanks, bye, or generic conversational banter.
   - NEVER classify simple greetings as SEARCH_PRODUCTS or START_NEW_LISTING.
2. "START_NEW_LISTING":
   - The user states a fresh, high-level intent to sell or list an item from scratch (e.g., "i want to sell a car", "i want to sell bmw", "i want to sell a camera", "list another item").
   - CRITICAL: DO NOT use this if the user is providing specific attributes, specs, or key-value pairs. 
3. "UPDATE_DRAFT":
   - The user is supplying listing data, filling out attributes, answering questions, or editing fields (e.g., "title: suzuki dzire", "price: 12k", "body_type: fiber", "fuel_type: petrol").
   - ALWAYS classify as UPDATE_DRAFT if the message contains product specifications or key-value data.
4. "EDIT_PUBLISHED":
   - The user wants to modify an existing, already published item in the database (usually referencing a product tag or ID).
5. "PRODUCT_FOLLOWUP":
   - The user is asking a question about a specific product.
6. "SEARCH_PRODUCTS":
   - The user wants to search, browse, view, or buy inventory (e.g., "show me all phones you have", "search for all vehicle you have", "do you have any iphone?", "find cars under 10k").

CRITICAL INSTRUCTIONS:
- Do NOT classify search or browsing questions as START_NEW_LISTING or UPDATE_DRAFT, even if vehicles or products are mentioned.
- For "detectedProductType", map whatever product or entity the user mentions to EXACTLY one of the allowed product type names from the list above. If the mentioned item does not match any allowed category or no category is mentioned, return null.

Respond with RAW JSON ONLY:
{
  "action": "SEARCH_PRODUCTS" | "START_NEW_LISTING" | "UPDATE_DRAFT" | "EDIT_PUBLISHED" | "PRODUCT_FOLLOWUP" | "GENERAL_CHAT",
  "detectedProductType": ${allowedTypesListEnum}
}`;

  const routerRawResponse = await ctx.llm.generateText(routerPrompt, {
    systemPrompt: 'You are a strict JSON classifier. Always return valid JSON without markdown wrapping.',
    jsonMode: true,
  });

  type RouterAction = 'SEARCH_PRODUCTS' | 'START_NEW_LISTING' | 'UPDATE_DRAFT' | 'EDIT_PUBLISHED' | 'PRODUCT_FOLLOWUP' | 'GENERAL_CHAT';
  
  let action: RouterAction = 'GENERAL_CHAT';
  let rawDetectedType: string | null = null;

  try {
    const cleanedJson = routerRawResponse.replace(/```json/gi, '').replace(/```/g, '').trim();
    const parsed = JSON.parse(cleanedJson);
    action = parsed.action || 'GENERAL_CHAT';
   console.log("model response: " + JSON.stringify(parsed));
    rawDetectedType = parsed.detectedProductType || null;
  } catch (e) {
    console.warn('Failed to parse router response JSON:', routerRawResponse);
  }
  
  // Validate detected type directly against existing DB types (case-insensitive fallback)
  let detectedProductType: string | null = null;
  if (rawDetectedType) {
    const matched = availableProductTypes.find(
      t => t.name.toLowerCase() === rawDetectedType?.toLowerCase()
    );
    detectedProductType = matched ? matched.name : null;
  }
    console.log("model resolved intent"+action)
  // Map router actions to SessionResolution intents
  const resolvedIntent: SessionResolution['intent'] = 
    (action === 'START_NEW_LISTING' || action === 'UPDATE_DRAFT') ? 'ADD_PRODUCT'
    : action === 'EDIT_PUBLISHED' ? 'EDIT_PRODUCT'
    : action === 'SEARCH_PRODUCTS' ? 'SEARCH_PRODUCTS'
    : action === 'PRODUCT_FOLLOWUP' ? 'PRODUCT_FOLLOWUP'
    : 'GENERAL_CHAT';

  const resolvedTag = regexExtractedTag || activeTag;

  // -------------------------------------------------------------------------
  // G. Guard: Missing Tag for EDIT / FOLLOWUP
  // -------------------------------------------------------------------------
  if ((resolvedIntent === 'EDIT_PRODUCT' || resolvedIntent === 'PRODUCT_FOLLOWUP') && !resolvedTag) {
    return {
      taskSession: activeSession ?? await ctx.prisma.taskSession.create({
        data: { userId, status: 'OPEN', sessionAnchor: { intent: resolvedIntent } }
      }),
      memoryContext: '',
      intent: resolvedIntent,
      productTag: null,
      clarificationMessage: 'Which product are you referring to? Please specify its tag (e.g., #VEH-1042).'
    };
  }

  // -------------------------------------------------------------------------
  // H. STATE MACHINE GUARD: Duplicate Active Draft Interception
  // -------------------------------------------------------------------------
  const currentDraft = (activeSession?.draftData as Record<string, any>) || {};
  const ignoredInitKeys = new Set(['tag', 'productType']);
  const hasPopulatedDraft = Object.keys(currentDraft).some(key => !ignoredInitKeys.has(key) && Boolean(currentDraft[key]));

  if (
    action === 'START_NEW_LISTING' &&
    activeSession &&
    activeIntent === 'ADD_PRODUCT' &&
    hasPopulatedDraft&&activeSession.sessionAnchor.productType===detectedProductType
  ) {
    const updated = await ctx.prisma.taskSession.update({
      where: { id: activeSession.id },
      data: {
        sessionAnchor: {
          ...activeAnchor,
          pendingClarification: 'DUPLICATE_ADD'
        }
      }
    });

    const activeItemTitle = currentDraft.title ? `"${currentDraft.title}"` : (activeProductType || 'item');

    return {
      taskSession: updated,
      memoryContext: '',
      intent: 'ADD_PRODUCT',
      productTag: activeTag,
      clarificationMessage: `You are currently working on a listing for ${activeItemTitle} (Tag: ${activeTag || 'In Progress'}). Would you like to continue editing it, or start fresh with a new one?`
    };
  }

  // -------------------------------------------------------------------------
  // I. Session Lifecycle & Target Session Resolution
  // -------------------------------------------------------------------------
  let targetSession: TaskSession;

  const shouldContinueActive =
    activeSession &&
    action !== 'START_NEW_LISTING' &&
    (
      // activeIntent === resolvedIntent ||
      resolvedIntent === 'GENERAL_CHAT' ||
      (activeIntent === 'ADD_PRODUCT' && action === 'UPDATE_DRAFT'||activeIntent ==='SEARCH_PRODUCTS'&& action==="SEARCH_PRODUCTS" && detectedProductType === activeProductType)
    );

  if (shouldContinueActive) {
    targetSession = activeSession;

    const typeToSet = detectedProductType || activeProductType;
    if (typeToSet !== activeProductType || (activeIntent !== resolvedIntent && resolvedIntent !== 'GENERAL_CHAT')) {
      targetSession = await ctx.prisma.taskSession.update({
        where: { id: activeSession.id },
        data: {
          sessionAnchor: {
            ...activeAnchor,
            intent: resolvedIntent !== 'GENERAL_CHAT' ? resolvedIntent : activeIntent,
            productType: typeToSet || undefined
          }
        }
      });
    }
  } else {
    if (activeSession) {
      await ctx.prisma.taskSession.update({
        where: { id: activeSession.id },
        data: { status: 'ABANDONED' }
      });
    }

    let assignedTag: string | undefined = undefined;
    const categoryForNewListing = detectedProductType || undefined;

    if (resolvedIntent === 'ADD_PRODUCT') {
      assignedTag = await generateUniqueTag(ctx.prisma, categoryForNewListing);
    }

    const newAnchor: SessionAnchor = {
      intent: resolvedIntent,
      productType: categoryForNewListing,
      TAG: assignedTag
    };

    targetSession = await ctx.prisma.taskSession.create({
      data: {
        userId,
        status: 'OPEN',
        sessionAnchor: newAnchor,
        draftData: assignedTag ? { tag: assignedTag, productType: categoryForNewListing } : {}
      }
    });
  }

  // -------------------------------------------------------------------------
  // J. Assemble Execution Memory Context
  // -------------------------------------------------------------------------
  const finalTag = (targetSession.sessionAnchor as SessionAnchor)?.TAG || resolvedTag;
  let boundProductContext = '';

  if (finalTag) {
    const product = await ctx.prisma.product.findUnique({
      where: { tag: finalTag },
      select: { tag: true, title: true, price: true, productType: true, attributes: true }
    });
    if (product) {
      boundProductContext = `[TARGET PRODUCT RECORD]\nTag: ${product.tag} | Title: ${product.title} | Price: $${product.price} | Type: ${product.productType}\nAttributes: ${JSON.stringify(product.attributes)}\n`;
    }
  }

  const draftContext = targetSession.draftData && Object.keys(targetSession.draftData).length > 0
    ? `[CURRENT DRAFT DATA]\n${JSON.stringify(targetSession.draftData, null, 2)}\n`
    : '';

  const deepMemories = await retrieveSessionContext(ctx, userId, targetSession.id, userChatInput);

  const memoryContext = [
    boundProductContext,
    draftContext,
    deepMemories ? `[RELEVANT MEMORY]\n${deepMemories}` : ''
  ].filter(Boolean).join('\n');

  return {
    taskSession: targetSession,
    memoryContext,
    intent: resolvedIntent,
    productTag: finalTag || null
  };
}
export async function saveSessionContext(
  ctx: ToolContext,
  taskSession: TaskSession,
  userChatInput: string,
  botResponse: BotMessage[] | string,
): Promise<void> {
  const anchor = (taskSession.sessionAnchor as Record<string, any>) || {};
  const tagHeader = anchor.TAG ? `[Tag: ${anchor.TAG}] ` : '';

  const enrichedUserInput = `${tagHeader}${userChatInput}`.trim();

  const messageList = typeof botResponse === 'string'
    ? [{ text: botResponse }]
    : Array.isArray(botResponse)
      ? botResponse
      : [];

  // Convert BotMessage[] into a single string for session memory
  const botTextContent = messageList
    .map((msg) => {
      const parts = [] as string[];
      if (msg.text) parts.push(msg.text);
      if (msg.imagePath) parts.push('[Image Attached]');
      return parts.join('\n');
    })
    .filter((text) => text.length > 0)
    .join('\n\n--- \n\n'); // Separate distinct messages cleanly

  const enrichedBotResponse = `${tagHeader}${botTextContent}`.trim();

  const { id, createdAt, userId, ...updatableFields } = taskSession;

  await ctx.prisma.$transaction(async (tx: any) => {
    await tx.taskSession.update({
      where: { id },
      data: {
        status: updatableFields.status,
        sessionAnchor: updatableFields.sessionAnchor as Prisma.InputJsonValue,
        draftData: updatableFields.draftData as Prisma.InputJsonValue,
        attributes: updatableFields.attributes as Prisma.InputJsonValue,
      },
    });

    await tx.sessionMessage.createMany({
      data: [
        {
          taskSessionId: id,
          userId,
          role: 'user',
          content: enrichedUserInput,
        },
        {
          taskSessionId: id,
          userId,
          role: 'assistant',
          content: enrichedBotResponse,
        },
      ],
    });
  });
}