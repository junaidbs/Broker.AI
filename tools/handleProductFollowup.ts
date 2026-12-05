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
  const anchor = (taskSession.sessionAnchor as Record<string, any>) || {};

  async function inferProductIdentifierFromMemory(): Promise<string | null> {
    if (!memoryContext || memoryContext.trim() === '') return null;

    const tagMatch = memoryContext.match(/#?([A-Z]{2,5}-\d{3,5})\b/i);
    if (tagMatch) return tagMatch[1].toUpperCase();

    const inferPrompt = `You are an assistant that extracts a referenced product Tag (e.g., CAR-1234) or the exact product title from prior conversation memory.
If the memory contains a direct product tag, output only the tag. Otherwise, output only the product title exactly as it appears. If nothing appropriate is found, output the single token: NONE

---CONTEXT---
${memoryContext}`;

    const extracted = (await ctx.llm.generateText(inferPrompt)).trim();
    if (!extracted || extracted.toUpperCase() === 'NONE') return null;
    return extracted.replace(/^#/, '');
  }

  let resolvedProduct: any = null;
  let resolvedIdentifier = productIdOrTag ? String(productIdOrTag).replace(/^#/, '') : null;

  if (!resolvedIdentifier && anchor.TAG) {
    resolvedIdentifier = String(anchor.TAG).replace(/^#/, '');
  }

  if (!resolvedIdentifier) {
    resolvedIdentifier = await inferProductIdentifierFromMemory();
  }

  if (resolvedIdentifier) {
    const normalizedIdentifier = String(resolvedIdentifier).trim();

    try {
      const byTag = await ctx.prisma.product.findUnique({ where: { tag: normalizedIdentifier.toUpperCase() } });
      if (byTag) resolvedProduct = byTag;
    } catch {
      // ignore
    }

    if (!resolvedProduct && !Number.isNaN(Number(normalizedIdentifier))) {
      try {
        resolvedProduct = await ctx.prisma.product.findUnique({ where: { id: Number(normalizedIdentifier) } });
      } catch {
        // ignore
      }
    }

    if (!resolvedProduct) {
      try {
        const byTitle = await ctx.prisma.product.findFirst({
          where: { title: { equals: normalizedIdentifier, mode: 'insensitive' } }
        });
        if (byTitle) resolvedProduct = byTitle;
      } catch {
        // ignore
      }
    }
  }

  if (!resolvedProduct && memoryContext && memoryContext.trim() !== '') {
    const titlePrompt = `From the conversation memory, extract the most-likely product title (short phrase) that the user and assistant were discussing. If none, reply NONE.

---CONTEXT---
${memoryContext}`;

    const maybeTitle = (await ctx.llm.generateText(titlePrompt)).trim();
    if (maybeTitle && maybeTitle.toUpperCase() !== 'NONE') {
      try {
        const byTitle = await ctx.prisma.product.findFirst({
          where: { title: { contains: maybeTitle, mode: 'insensitive' } }
        });
        if (byTitle) resolvedProduct = byTitle;
      } catch {
        // ignore
      }
    }
  }

  if (!resolvedProduct) {
    return [{
      text: '🤖 AI: I could not identify which product you are referring to. Please provide the product Tag (e.g., <b>#CAR-1234</b>) or the product name.'
    }];
  }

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
  Object.assign(taskSession, updatedSession);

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

Respond in plain text. Begin with a single sentence summary of the product (title + 1 key property), then answer the question, then (if useful) list 1-2 suggested next actions.`;

  const rawMessage = await ctx.llm.generateText(answerPrompt, {
    systemPrompt: 'You are a concise product assistant.'
  });

  const safeMessage = rawMessage.trim().replace(/\*\*(.*?)\*\*/g, '<b>$1</b>');

  return [{
    text: safeMessage,
    imagePath: resolvedProduct.images && resolvedProduct.images.length > 0 ? resolvedProduct.images[0] : undefined
  }];
}