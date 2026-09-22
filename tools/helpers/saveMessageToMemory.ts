import { ToolContext } from '../types';

export async function saveMessageToMemory(
  ctx: ToolContext,
  userId: string, // Updated
  role: 'user' | 'assistant',
  content: string
): Promise<void> {
  const embedding = await ctx.llm.embedText(content);
  const vectorString = JSON.stringify(embedding);

  await ctx.prisma.$executeRaw`
    INSERT INTO "SessionMessage" ("id", "userId", "role", "content", "embedding", "createdAt")
    VALUES (
      gen_random_uuid(),
      ${userId}, -- Updated
      ${role},
      ${content},
      ${vectorString}::vector,
      NOW()
    )
  `;
}
