import { ToolContext } from '../types';

export async function retrieveSessionContext(ctx: ToolContext, sessionId: string, currentQuery: string): Promise<string> {
  const recentBuffer: any[] = await ctx.prisma.$queryRaw`
    SELECT "role", "content" 
    FROM "SessionMessage"
    WHERE "sessionId" = ${sessionId}
    ORDER BY "createdAt" DESC
    LIMIT 4;
  `;
  recentBuffer.reverse();

  const queryEmbedRes = await ctx.ollama.embeddings({ model: 'mxbai-embed-large', prompt: currentQuery });
  const queryVector = JSON.stringify(queryEmbedRes.embedding);

  const semanticRecall: any[] = await ctx.prisma.$queryRaw`
    SELECT "role", "content", 1 - ("embedding" <=> ${queryVector}::vector) AS similarity
    FROM "SessionMessage"
    WHERE "sessionId" = ${sessionId}
      AND "embedding" IS NOT NULL
    ORDER BY "embedding" <=> ${queryVector}::vector ASC
    LIMIT 3;
  `;

  let memoryContext = "--- RECENT CONVERSATION HISTORY (Buffer) ---\n";
  if (recentBuffer.length === 0) {
    memoryContext += "(No prior messages)\n";
  } else {
    recentBuffer.forEach(m => { memoryContext += `${m.role.toUpperCase()}: ${m.content}\n`; });
  }

  memoryContext += "\n--- SEMANTICALLY RELEVANT PAST MEMORIES ---\n";
  const uniqueSemantic = semanticRecall.filter(
    s => !recentBuffer.some(b => b.content === s.content) && s.similarity >= 0.45
  );

  if (uniqueSemantic.length === 0) {
    memoryContext += "(No relevant deep memories found)\n";
  } else {
    uniqueSemantic.forEach(s => { memoryContext += `[Relevance: ${(s.similarity * 100).toFixed(0)}%] ${s.role.toUpperCase()}: ${s.content}\n`; });
  }

  return memoryContext;
}
