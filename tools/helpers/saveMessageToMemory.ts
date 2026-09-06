import { ToolContext } from '../types';

export async function saveMessageToMemory(
  ctx: ToolContext,
  sessionId: string,
  role: 'user' | 'assistant',
  content: string
): Promise<void> {
  // Generate vector embedding via switchable provider (Gemini / Ollama)
  const embedding = await ctx.llm.embedText(content);
  const vectorString = JSON.stringify(embedding);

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