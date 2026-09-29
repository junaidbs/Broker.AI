import { ToolContext } from '../types';

export async function retrieveSessionContext(
  ctx: ToolContext,
  userId: number,           // Pass userId for cross-session recall
  taskSessionId: number,    // Pass taskSessionId for active session context
  currentQuery: string
): Promise<string> {
  // 1. Fetch recent sequential turns for the CURRENT task (6-8 turns is optimal)
  const recentBuffer: { role: string; content: string }[] = await ctx.prisma.$queryRaw`
    SELECT "role", "content" 
    FROM "SessionMessage"
    WHERE "taskSessionId" = ${taskSessionId}
    ORDER BY "createdAt" DESC
    LIMIT 8;
  `;
  recentBuffer.reverse();

  // 2. Short-circuit: Skip embedding call for tiny confirmation inputs
  const trimmed = currentQuery.trim().toLowerCase();
  const isTrivial =
    trimmed.length < 4 ||
    ['yes', 'no', 'confirm', 'cancel', 'ok', 'okay', 'sure'].includes(trimmed);

  let uniqueSemantic: { role: string; content: string; similarity: number }[] = [];

  if (!isTrivial) {
    try {
      const queryEmbedding = await ctx.llm.embedText(currentQuery);
      const queryVector = JSON.stringify(queryEmbedding);

      // 3. Query PAST sessions for this user (cross-session memory)
      // Note: We exclude the active taskSessionId because recent turns already cover it
      const semanticRecall: { role: string; content: string; similarity: number }[] =
        await ctx.prisma.$queryRaw`
          SELECT m."role", m."content", 1 - (m."embedding" <=> ${queryVector}::vector) AS similarity
          FROM "SessionMessage" m
          WHERE m."userId" = ${userId}
            AND m."taskSessionId" != ${taskSessionId}
            AND m."embedding" IS NOT NULL
          ORDER BY m."embedding" <=> ${queryVector}::vector ASC
          LIMIT 3;
        `;

      uniqueSemantic = semanticRecall.filter((s) => s.similarity >= 0.55);
    } catch (err) {
      console.warn('Vector recall failed, continuing with buffer only:', err);
    }
  }

  // 4. Assemble context cleanly
  const sections: string[] = [];

  if (recentBuffer.length > 0) {
    const bufferText = recentBuffer
      .map((m) => `${m.role.toUpperCase()}: ${m.content.replace(/\n+/g, ' ')}`)
      .join('\n');
    sections.push(`--- RECENT CONVERSATION (Active Task) ---\n${bufferText}`);
  }

  if (uniqueSemantic.length > 0) {
    const memoryText = uniqueSemantic
      .map(
        (s) =>
          `[Similarity: ${(s.similarity * 100).toFixed(0)}%] ${s.role.toUpperCase()}: ${s.content.replace(/\n+/g, ' ')}`
      )
      .join('\n');
    sections.push(`--- RELEVANT PAST MEMORIES (Other Sessions) ---\n${memoryText}`);
  }

  return sections.join('\n\n');
}