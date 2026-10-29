import { PrismaClient, TaskSession, Prisma } from '../../generated/prisma/client'; 
import { BotMessage } from '../../types'; 
import { ToolContext } from '../types'; 
import { retrieveSessionContext } from './retrieveSessionContext'; 

export type RouterAction = 
  | 'SEARCH_PRODUCTS' 
  | 'START_NEW_LISTING' 
  | 'UPDATE_DRAFT' 
  | 'EDIT_PUBLISHED' 
  | 'PRODUCT_FOLLOWUP' 
  | 'GENERAL_CHAT';

export interface SessionAnchor { 
  productType?: string; 
  TAG?: string; 
  intent?: string; 
  rawAction?: RouterAction;        // Raw action/intent returned from Laya
  rawIntent?: string;              // Alias for flexibility
  resolvedIntent?: string; 
  resvolvedIntent?: string;        // Kept optional for backwards compatibility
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
  userId: number, 
  userChatInput: string 
): Promise<SessionResolution> { 
  const cleanInput = userChatInput.trim().toLowerCase(); 

  // A. Fetch the latest OPEN task session for the user 
  const activeSession = await ctx.prisma.taskSession.findFirst({ 
    where: { userId, status: 'OPEN' }, 
    orderBy: { createdAt: 'desc' } 
  }); 

  const activeAnchor = (activeSession?.sessionAnchor as unknown as SessionAnchor) || {}; 
  const activeTag = activeAnchor.TAG || null; 
  const activeProductType = activeAnchor.productType || null; 
  const activeIntent = activeAnchor.intent || null; 
  const activeResolvedIntent = activeAnchor.resolvedIntent || activeAnchor.resvolvedIntent || activeIntent || null;
  const activeRawAction = activeAnchor.rawAction || activeAnchor.rawIntent || null;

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
          sessionAnchor: { 
            intent: 'ADD_PRODUCT', 
            resolvedIntent: 'ADD_PRODUCT',
            resvolvedIntent: 'ADD_PRODUCT',
            rawAction: 'START_NEW_LISTING',
            rawIntent: 'START_NEW_LISTING',
            productType: activeProductType, 
            TAG: newTag 
          }, 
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
          sessionAnchor: { 
            ...activeAnchor, 
            pendingClarification: null,
            resolvedIntent: 'ADD_PRODUCT',
            rawAction: 'UPDATE_DRAFT',
            rawIntent: 'UPDATE_DRAFT'
          } 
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

  // ------------------------------------------------------------------------- 
  // C. COMBINE RAW INTENT / RESOLVED INTENT & PRODUCT TYPE FOR LAYA
  // ------------------------------------------------------------------------- 
  let recentDialogue = ''; 
  if (activeSession) { 
    // Prioritize the raw Laya action from the previous turn so Laya understands follow-ups
    const intentToPass = activeRawAction || activeResolvedIntent;
    const historySegments: string[] = [];
    
    if (intentToPass) historySegments.push(`previousIntent: ${intentToPass}`);
    if (activeProductType) historySegments.push(`productType: ${activeProductType}`);
    
    if(intentToPass=='START_NEW_LISTING' || intentToPass=='UPDATE_DRAFT'){
      recentDialogue=`Draft in progress for ${activeProductType || 'item'}`;
    }
    else if(intentToPass=='EDIT_PUBLISHED'){
    recentDialogue = `Edit in progress for ${activeProductType || 'item'} with tag ${activeTag || 'unknown'}`;
    }
     else if(intentToPass=='PRODUCT_FOLLOWUP'){
    recentDialogue = `product follow-up in progress for ${activeProductType || 'item'} with tag ${activeTag || 'unknown'}`;
    }
    else if(intentToPass=='SEARCH_PRODUCTS'){
      recentDialogue = `Searching for products of type ${activeProductType || 'unknown'}`;
    }
  } 

  // D. Deterministic tag identification 
  const regexExtractedTag = extractTagFromText(userChatInput); 

  // ------------------------------------------------------------------------- 
  // E. FETCH DYNAMIC PRODUCT TYPES FOR CLASSIFIER REFERENCE 
  // ------------------------------------------------------------------------- 
  const availableProductTypes = await ctx.prisma.productType.findMany({ 
    select: { name: true, label: true } 
  }); 

  // ------------------------------------------------------------------------- 
  // F. STAGE 1: ISOLATED INTENT ROUTER (LAYA)
  // ------------------------------------------------------------------------- 
  const layaApiUrl = process.env.LAYA_API_URL || 'http://192.168.1.5:11435/predict'; 
  const layaResponse = await fetch(layaApiUrl, { 
    method: 'POST', 
    headers: { 'Content-Type': 'application/json' }, 
    body: JSON.stringify({ 
      conversation_history: recentDialogue, 
      current_user_message: userChatInput, 
    }), 
  }); 

  if (!layaResponse.ok) { 
    const errorBody = await layaResponse.text().catch(() => ''); 
    throw new Error(`Laya API request failed (${layaResponse.status}): ${errorBody || layaResponse.statusText}`); 
  } 

  const layaResult: any = await layaResponse.json(); 
  console.log('Laya response:', JSON.stringify(layaResult)); 

  const readLayaAnswer = (value: any): string | null => { 
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') { 
      return String(value); 
    } 
    if (value && typeof value === 'object') { 
      for (const key of ['choice', 'answer', 'value', 'label', 'prediction']) { 
        const candidate = value[key]; 
        if (typeof candidate === 'string' || typeof candidate === 'number' || typeof candidate === 'boolean') { 
          return String(candidate); 
        } 
      } 
    } 
    return null; 
  }; 

  const answers = layaResult?.answers ?? layaResult; 
  const rawAction = readLayaAnswer(answers?.action) 
    ?? readLayaAnswer(answers?.intent) 
    ?? readLayaAnswer(layaResult?.action) 
    ?? readLayaAnswer(layaResult?.intent); 
  const rawType = readLayaAnswer(answers?.detectedProductType) 
    ?? readLayaAnswer(answers?.productType) 
    ?? readLayaAnswer(layaResult?.detectedProductType) 
    ?? readLayaAnswer(layaResult?.productType); 

  const allowedActions: RouterAction[] = [ 
    'SEARCH_PRODUCTS', 'START_NEW_LISTING', 'UPDATE_DRAFT', 
    'EDIT_PUBLISHED', 'PRODUCT_FOLLOWUP', 'GENERAL_CHAT', 
  ]; 
  const normalizedAction = (rawAction || '').trim().toUpperCase(); 
  let action: RouterAction = allowedActions.includes(normalizedAction as RouterAction) 
    ? (normalizedAction as RouterAction) 
    : 'GENERAL_CHAT'; 

  const rawDetectedType: string | null = rawType && rawType.trim().toLowerCase() !== 'null' 
    ? rawType.trim() 
    : null; 

  if (!rawAction) { 
    console.warn('Laya response did not contain an action answer; defaulting to GENERAL_CHAT.', layaResult); 
  } 

  // Validate detected type directly against existing DB types (case-insensitive fallback) 
  let detectedProductType: string | null = null; 
  if (rawDetectedType) { 
    const matched = availableProductTypes.find( 
      t => t.name.toLowerCase() === rawDetectedType?.toLowerCase() 
    ); 
    detectedProductType = matched ? matched.name : null; 
  } 
  console.log("model raw action: " + action); 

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
    const fallbackAnchor: SessionAnchor = {
      ...activeAnchor,
      intent: resolvedIntent,
      resolvedIntent,
      resvolvedIntent: resolvedIntent,
      rawAction: action,
      rawIntent: action,
      productType: detectedProductType || activeProductType || undefined
    };

    const sessionToUse = activeSession 
      ? await ctx.prisma.taskSession.update({
          where: { id: activeSession.id },
          data: { sessionAnchor: fallbackAnchor as Prisma.InputJsonValue }
        })
      : await ctx.prisma.taskSession.create({ 
          data: { userId, status: 'OPEN', sessionAnchor: fallbackAnchor as Prisma.InputJsonValue } 
        });

    return { 
      taskSession: sessionToUse, 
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
    hasPopulatedDraft && 
    activeProductType === detectedProductType 
  ) { 
    const updated = await ctx.prisma.taskSession.update({ 
      where: { id: activeSession.id }, 
      data: { 
        sessionAnchor: { 
          ...activeAnchor, 
          resolvedIntent,
          resvolvedIntent: resolvedIntent,
          rawAction: action,
          rawIntent: action,
          pendingClarification: 'DUPLICATE_ADD' 
        } as Prisma.InputJsonValue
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
      resolvedIntent === 'GENERAL_CHAT' || 
      (activeIntent === 'ADD_PRODUCT' && action === 'UPDATE_DRAFT') || 
      (activeIntent === 'SEARCH_PRODUCTS' && action === 'SEARCH_PRODUCTS' && detectedProductType === activeProductType) 
    ); 

  if (shouldContinueActive) { 
    targetSession = activeSession; 

    const typeToSet = detectedProductType || activeProductType; 
    const nextIntent = resolvedIntent !== 'GENERAL_CHAT' ? resolvedIntent : activeIntent;

    if (
      typeToSet !== activeProductType || 
      activeIntent !== nextIntent || 
      activeResolvedIntent !== resolvedIntent ||
      activeRawAction !== action
    ) { 
      targetSession = await ctx.prisma.taskSession.update({ 
        where: { id: activeSession.id }, 
        data: { 
          sessionAnchor: { 
            ...activeAnchor, 
            intent: nextIntent || undefined, 
            resolvedIntent,
            resvolvedIntent: resolvedIntent,
            rawAction: action,
            rawIntent: action,
            productType: typeToSet || undefined 
          } as Prisma.InputJsonValue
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
      resolvedIntent,
      resvolvedIntent: resolvedIntent, 
      rawAction: action,
      rawIntent: action,
      TAG: assignedTag 
    }; 

    targetSession = await ctx.prisma.taskSession.create({ 
      data: { 
        userId, 
        status: 'OPEN', 
        sessionAnchor: newAnchor as Prisma.InputJsonValue, 
        draftData: assignedTag ? { tag: assignedTag, productType: categoryForNewListing } : {} 
      } 
    }); 
  } 

  // ------------------------------------------------------------------------- 
  // J. Assemble Execution Memory Context 
  // ------------------------------------------------------------------------- 
  const finalTag = (targetSession.sessionAnchor as unknown as SessionAnchor)?.TAG || resolvedTag; 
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
  botResponse: BotMessage[],
): Promise<void> {
  const anchor = (taskSession.sessionAnchor as Record<string, any>) || {};
  const tagHeader = anchor.TAG ? `[Tag: ${anchor.TAG}] ` : '';

  const enrichedUserInput = `${tagHeader}${userChatInput}`.trim();

  // Convert BotMessage[] into a single string for session memory
  const botTextContent = botResponse
    .map((msg) => {
      const parts = [];
      if (msg.text) parts.push(msg.text);
      if (msg.imagePath) parts.push(`[Image Attached]`);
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