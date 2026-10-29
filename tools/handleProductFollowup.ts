import { TaskSession } from '../generated/prisma/client';
import { BotMessage } from '../types';
import { ToolContext } from './types';

/**
 * handleProductFollowup
 * - Resolves a target product from an explicit identifier (Tag or ID) or from conversation memory
 * - Loads the product record from the database
 * - Uses the unified LLM service to produce a concise response
 */
export async function handleProductFollowup(
  ctx: ToolContext,
  userQuery: string,
  productIdOrTag?: string | null,
  memoryContext: string = '',
  taskSession: TaskSession
): Promise<BotMessage[]> {
  
  // Helper: try to resolve product Tag or Title from memory using the LLM
  async function inferProductIdentifierFromMemory(): Promise<string | null> {
    if (!memoryContext || memoryContext.trim() === '') return null;

    const inferPrompt = `You are an assistant that extracts a referenced product Tag (e.g., CAR-1234) or the exact product title from prior conversation memory.
If the memory contains a direct product tag (with or without the #), output only the tag. Otherwise, output only the product title exactly as it appears. If nothing appropriate is found, output the single token: NONE

---CONTEXT---
${memoryContext}`;

    const extracted = (await ctx.llm.generateText(inferPrompt)).trim();
    if (!extracted || extracted.toUpperCase() === 'NONE') return null;
    // Strip hash if it exists so we have the raw tag
    return extracted.replace(/^#/, '');
  }

  let resolvedProduct: any = null;
  
  // Clean up explicit input if passed (e.g., removing '#' from '#CAR-123')
  let resolvedIdentifier = productIdOrTag ? String(productIdOrTag).replace(/^#/, '') : null;

  // Step 1: Check session anchor first if no explicit ID/Tag was passed
  const anchor = (taskSession.sessionAnchor as Record<string, any>) || {};
  if (!resolvedIdentifier && anchor.TAG) {
    resolvedIdentifier = anchor.TAG;
  }

  // Step 2: If still no identifier, attempt to infer from memory
  if (!resolvedIdentifier) {
    resolvedIdentifier = await inferProductIdentifierFromMemory();
  }

  // Step 3: Attempt to fetch by Tag, ID, or Title
  if (!resolvedProduct && resolvedIdentifier) {
    try {
      // 1st Attempt: By unique Tag
      resolvedProduct = await ctx.prisma.product.findUnique({ where: { tag: resolvedIdentifier } });
    } catch (e) {
      // ignore
    }

    if (!resolvedProduct && !isNaN(Number(resolvedIdentifier))) {
      try {
        // 2nd Attempt: By numerical ID
        resolvedProduct = await ctx.prisma.product.findUnique({ where: { id: Number(resolvedIdentifier) } });
      } catch (e) {
        // ignore
      }
    }

    if (!resolvedProduct) {
      try {
        // 3rd Attempt: By exact Title
        const byTitle = await ctx.prisma.product.findFirst({ where: { title: resolvedIdentifier } });
        if (byTitle) {
          resolvedProduct = byTitle;
        }
      } catch (e) {
        // ignore
      }
    }
  }

  // Step 4: If still no product and memoryContext exists, try to find by fuzzy title match
  if (!resolvedProduct && memoryContext && memoryContext.trim() !== '') {
    const titlePrompt = `From the conversation memory, extract the most-likely product title (short phrase) that the user and assistant were discussing. If none, reply NONE.

---CONTEXT---
${memoryContext}`;

    const maybeTitle = (await ctx.llm.generateText(titlePrompt)).trim();
    if (maybeTitle && maybeTitle.toUpperCase() !== 'NONE') {
      try {
        const byTitle = await ctx.prisma.product.findFirst({ where: { title: maybeTitle } });
        if (byTitle) {
          resolvedProduct = byTitle;
        }
      } catch (e) {
        // ignore
      }
    }
  }

  if (!resolvedProduct) {
    return [{ 
      text: `🤖 AI: I couldn't identify which product you're referring to. Please provide the product Tag (e.g., <b>#CAR-1234</b>) or the product name.` 
    }];
  }

  // Persist the identified product to the taskSession anchor so we don't have to guess next time
  const updatedSession = await ctx.prisma.taskSession.update({
    where: { id: taskSession.id },
    data: {
      sessionAnchor: {
        ...anchor,
        TAG: resolvedProduct.tag,
        targetId: resolvedProduct.id,
        productType: resolvedProduct.productType
      }
    }
  });
  Object.assign(taskSession, updatedSession); // Mutate reference for immediate use

  // Prepare a concise product summary and answer the follow-up question using the LLM
  const productPayload = {
    id: resolvedProduct.id,
    tag: resolvedProduct.tag,
    title: resolvedProduct.title,
    price: resolvedProduct.price,
    description: resolvedProduct.description,
    productType: resolvedProduct.productType,
    attributes: resolvedProduct.attributes || {},
    createdAt: resolvedProduct.createdAt
  };

  const answerPrompt = `Given the JSON product record below and the user's follow-up question, provide a short, clear answer (3-8 sentences) that directly addresses the question. If the user asks for comparisons, suggest 2 next actions.

Product JSON:
${JSON.stringify(productPayload, null, 2)}

User follow-up question:
"${userQuery}"

Respond in plain text. Begin with a single sentence summary of the product (title + 1 key property), then answer the question, then (if useful) list 1-2 suggested next actions. Use <b>text</b> for bolding.`;

  const rawMessage = await ctx.llm.generateText(answerPrompt, {
    systemPrompt: 'You are a concise product assistant.'
  });

  // Ensure any LLM-generated Markdown bolding is converted to Telegram-safe HTML bolding
  const safeMessage = rawMessage.trim().replace(/\*\*(.*?)\*\*/g, '<b>$1</b>');

  return [{
    text: safeMessage,
    // Attach the first image of the product if it exists
    imagePath: resolvedProduct.images && resolvedProduct.images.length > 0 ? resolvedProduct.images[0] : undefined
  }];
}