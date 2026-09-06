import { ToolContext } from '../types';

export async function saveMessageToMemory(ctx: ToolContext, sessionId: string, role: 'user' | 'assistant', content: string) {
  const embedRes = await ctx.ollama.embeddings({ model: 'mxbai-embed-large', prompt: content });
  const vectorString = JSON.stringify(embedRes.embedding);

  await ctx.prisma.$executeRaw`
    INSERT INTO "SessionMessage" ("id", "sessionId", "role", "content", "embedding", "createdAt")
    VALUES (
      gen_random_uuid(),
      ${sessionId},
      ${role},
      ${content},
      ${vectorString}::vector,
      NOW()
    )
  `;
}
