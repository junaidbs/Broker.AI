import { ToolContext } from './types';

/**
 * handleProductFollowup
 * - Resolves a target product from an explicit productId or from conversation memory
 * - Loads the product record from the database
 * - Uses the LLM to produce a concise, helpful response to the user's follow-up question
 */
export async function handleProductFollowup(
    ctx: ToolContext,
    userQuery: string,
    productId?: string | null,
    memoryContext: string = ''
): Promise<{ message: string; product?: any }> {
  // Helper: try to resolve productId from memory using the LLM
  async function inferProductIdFromMemory(): Promise<string | null> {
    if (!memoryContext || memoryContext.trim() === '') return null;

    const inferPrompt = `You are an assistant that extracts a referenced product identifier or the exact product title from prior conversation memory.
If the memory contains a direct product id, output only the id. Otherwise, output only the product title exactly as it appears. If nothing appropriate is found, output the single token: NONE`;

    const resp = await ctx.ollama.chat({
      model: 'llama3.2',
      messages: [{ role: 'user', content: inferPrompt + "\n\n---CONTEXT---\n" + memoryContext }]
    });

    const extracted = resp.message.content.trim();
    if (!extracted || extracted.toUpperCase() === 'NONE') return null;
    return extracted;
  }

  let resolvedProduct: any = null;
  let resolvedId = productId;

  // Step 1: if no productId, attempt to infer from memory
  if (!resolvedId) {
    const inferred = await inferProductIdFromMemory();
    if (inferred) {
      // try to treat it as an id first
      try {
        const maybe = await ctx.prisma.product.findUnique({ where: { id: inferred } as any });
        if (maybe) {
          resolvedProduct = maybe;
          resolvedId = maybe.id;
        } else {
          // not an id, try by title
          const byTitle = await ctx.prisma.product.findFirst({ where: { title: inferred } as any });
          if (byTitle) {
            resolvedProduct = byTitle;
            resolvedId = byTitle.id;
          }
        }
      } catch (e) {
        // fall through — will try other resolution below
      }
    }
  }

  // Step 2: if we still don't have product object but have an id, fetch it
  if (!resolvedProduct && resolvedId) {
    try {
      resolvedProduct = await ctx.prisma.product.findUnique({ where: { id: resolvedId } as any });
    } catch (e) {
      // ignore and continue
    }
  }

  // Step 3: if still no product and memoryContext exists, try to find by title fuzzy match
  if (!resolvedProduct && memoryContext && memoryContext.trim() !== '') {
    // ask LLM for the product title and then try to fetch by title
    const titlePrompt = `From the conversation memory, extract the most-likely product title (short phrase) that the user and assistant were discussing. If none, reply NONE.`;
    const titleResp = await ctx.ollama.chat({ model: 'llama3.2', messages: [{ role: 'user', content: titlePrompt + "\n\n" + memoryContext }] });
    const maybeTitle = titleResp.message.content.trim();
    if (maybeTitle && maybeTitle.toUpperCase() !== 'NONE') {
      try {
        const byTitle = await ctx.prisma.product.findFirst({ where: { title: maybeTitle } as any });
        if (byTitle) {
          resolvedProduct = byTitle;
          resolvedId = byTitle.id;
        }
      } catch (e) {
        // ignore
      }
    }
  }

  if (!resolvedProduct) {
    return { message: `🤖 AI: I couldn't identify which product you're referring to. Please provide the product id or name.` };
  }

  // Prepare a concise product summary and answer the follow-up question using the LLM
  const productPayload = {
    id: resolvedProduct.id,
    title: resolvedProduct.title,
    price: resolvedProduct.price,
    description: resolvedProduct.description,
    productType: resolvedProduct.productType,
    attributes: resolvedProduct.attributes || {},
    createdAt: resolvedProduct.createdAt
  };

  const answerPrompt = `You are a concise product assistant. Given the JSON product record below and the user's follow-up question, provide a short, clear answer (3-8 sentences) that directly addresses the question. If the user asks for comparisons, suggest 2 next actions (e.g., "show similar products" or "show specs").

Product JSON:
${JSON.stringify(productPayload, null, 2)}

User follow-up question:
"${userQuery}"

Respond in plain text. Begin with a single sentence summary of the product (title + 1 key property), then answer the question, then (if useful) list 1-2 suggested next actions.`;

  const answerResp = await ctx.ollama.chat({
    model: 'llama3.2',
    messages: [{ role: 'user', content: answerPrompt }]
  });

  const message = answerResp.message.content.trim();
  return { message, product: productPayload };
}
