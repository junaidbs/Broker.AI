import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';
import prismaConfig from './prisma.config';
import * as readline from 'readline';
import { createLLMClient } from './llmClient';
import { getSessionContext, saveSessionContext } from './tools/helpers';
import { processAndListProduct } from './tools/processAndListProduct';
import { searchProductsSemantically } from './tools/searchProductsSemantically';
import { editProductContextually } from './tools/editProductContextually';
import { handleProductFollowup } from './tools/handleProductFollowup';
import { BotMessage } from './types';

// Initialize DB Engine Connection
const connectionString =
  typeof prismaConfig.datasource?.url === 'function'
    ? prismaConfig.datasource.url()
    : prismaConfig.datasource?.url;

const pool = new Pool({ connectionString });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });

// Initialize Switchable LLM Client
const llm = createLLMClient();
const ctx = { prisma, llm };


export interface UnifiedMessagePayload {
  userChat: string; // Contains the text message or the image(s) caption
  images: string[]; // List of local file paths (empty array [] if text-only)
}

/**
 * 🎛️ MASTER CONTEXT-AWARE ROUTER & DISPATCHER
 */
export async function handleUserMessage(userRefId: string, payload: UnifiedMessagePayload): Promise<BotMessage[]> {
  const normalizedRefId = String(userRefId ?? '').trim();
  const safePayload: UnifiedMessagePayload = {
    userChat: String(payload?.userChat ?? '').trim(),
    images: Array.isArray(payload?.images) ? payload.images.filter(Boolean) : [],
  };

  console.log(`\n📝 [External UserRef ${normalizedRefId}]: "${safePayload.userChat}"`);

  let userId: number;

  // 1. Ensure user exists in the database by their external Ref ID
  try {
    const user = await ctx.prisma.user.upsert({
      where: { userRefID: normalizedRefId },
      update: {},
      create: {
        userRefID: normalizedRefId,
        name: `User ${normalizedRefId.substring(0, 5) || 'guest'}`,
        email: normalizedRefId ? `${normalizedRefId}@example.local` : `guest-${Date.now()}@example.local`,
        appType: 'default',
      },
    });
    userId = user.id;
  } catch (err) {
    throw new Error(`Failed to verify/create user record for Ref ID ${normalizedRefId}: ${err}`);
  }

  let userChatInput = safePayload.userChat;
  if (safePayload.images.length > 0) {
    console.log(`📸 [External UserRef ${normalizedRefId}]: Received ${safePayload.images.length} image(s)`);
    userChatInput = `${safePayload.userChat}\n[Attached Product Images: ${safePayload.images.join(', ')}]`;
  }

  // 2. Resolve session, detect intent, and build targeted context in one step
  const { taskSession, memoryContext, intent, productTag, clarificationMessage } =
    await getSessionContext(ctx, userId, userChatInput);

  console.log(`🔍 Intent: ${intent} | Session: ${taskSession.id} | Tag: ${productTag || 'None'}`);

  // 3. Early exit if clarification is needed (e.g., missing product tag for EDIT/FOLLOWUP)
  if (clarificationMessage) {
    console.log(`⚠️ Clarification required: "${clarificationMessage}"`);
    await saveSessionContext(ctx, taskSession, userChatInput, clarificationMessage);
    return [{ text: clarificationMessage }];  
  }

  let botResponse : BotMessage[] = [];
  let updatedTag: string | null = productTag;

  // 4. Dispatch to Sub-Agents with clean task context & active session ID
  try {
    switch (intent) {
      case 'ADD_PRODUCT': {
        const res = await processAndListProduct(
          ctx,
          userId,
          payload,
          memoryContext,
          taskSession
        );
        botResponse = res;
        
        break;
      }

      case 'SEARCH_PRODUCTS': {
        const res = await searchProductsSemantically(
          ctx,
          userChatInput,
          memoryContext,
          taskSession
        );
        botResponse = res;
        
        break;
      }

      case 'PRODUCT_FOLLOWUP': {
        const res = await handleProductFollowup(
          ctx,
          userChatInput,
          productTag,
          memoryContext,
          taskSession
        );
        botResponse = res;
       
        break;
      }

      case 'EDIT_PRODUCT': {
        const res = await editProductContextually(
          ctx,
          userId,
          userChatInput,
          productTag,
          taskSession
        );
        botResponse = res;
        
        break;
      }

      case 'GENERAL_CHAT':
      default: {
        const chatResponseText = await ctx.llm.generateText(userChatInput, {
          systemPrompt: `You are a helpful AI Agent operating a marketplace.\nUse this context if relevant:\n${memoryContext}`,
        });
        botResponse = [{ text: `🤖 AI: ${chatResponseText}` }];
        break;
      }
    }
  } catch (error) {
    console.error('❌ Sub-agent execution failed:', error);
    botResponse = [{ text: 'I ran into an issue processing that request. Could you please try again?' }];
  }

  // 5. Update session anchor if a new product tag was bound during tool execution
  const currentAnchor = (taskSession.sessionAnchor as Record<string, any>) || {};
  const latestTag = (taskSession.sessionAnchor as Record<string, any>)?.TAG || updatedTag || productTag;
  if (latestTag && currentAnchor.TAG !== latestTag) {
    await ctx.prisma.taskSession.update({
      where: { id: taskSession.id },
      data: {
        sessionAnchor: {
          ...currentAnchor,
          TAG: latestTag,
        },
      },
    });
  }
  updatedTag = latestTag;

  // 6. Save turns with tag metadata to PostgreSQL
  await saveSessionContext(ctx, taskSession, userChatInput, botResponse);

  return botResponse;
}

// ==========================================
// INTERACTIVE CONSOLE DRIVER TERMINAL LOOP
// ==========================================
async function main() {
  const activeSessionUserId = '1';

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  console.log('\n==========================================');
  console.log(`🤖 Marketplace active! Provider: [${ctx.llm.provider.toUpperCase()}]`);
  console.log(`🔒 Operating under User ID: '${activeSessionUserId}'`);
  console.log('==========================================\n');

  const askQuestion = () => {
    rl.question('\nYou: ', async (userInput) => {
      const trimmed = userInput.trim();
      if (trimmed.toLowerCase() === 'exit') {
        rl.close();
        await prisma.$disconnect();
        await pool.end();
        return;
      }
      if (!trimmed) {
        askQuestion();
        return;
      }

      try {
        const responseText = await handleUserMessage(activeSessionUserId, {
          userChat: trimmed,
          images: [],
        });
        console.log(`\n${JSON.stringify(responseText, null, 2)}`);
      } catch (error) {
        console.error('\n❌ System Error:', error);
      }
      askQuestion();
    });
  };

  askQuestion();
}

// Uncomment to run directly via ts-node:
// main();