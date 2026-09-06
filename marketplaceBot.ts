import ollama from 'ollama';
import { Pool } from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { PrismaClient } from './generated/prisma/client';
import prismaConfig from './prisma.config';
import * as readline from 'readline';
import { saveMessageToMemory, retrieveSessionContext } from './tools/helpers';
import { getNormalizedMarketplaceConstraints } from './tools/getNormalizedMarketplaceConstraints';
import { processAndListProduct } from './tools/processAndListProduct';
import { searchProductsSemantically } from './tools/searchProductsSemantically';
import { editProductContextually } from './tools/editProductContextually';
import { handleProductFollowup } from './tools/handleProductFollowup';

// Initialize DB Engine Connection
const connectionString = typeof prismaConfig.datasource?.url === 'function' ? prismaConfig.datasource.url() : prismaConfig.datasource?.url;
const pool = new Pool({ connectionString });
const adapter = new PrismaPg(pool);
const prisma = new PrismaClient({ adapter });
const ctx = { prisma, ollama };

// ==========================================
// 🧠 SESSION MEMORY TRACKER (State Engine)
// ==========================================
let lastInteractedProductId: string | null = null;


// saveMessageToMemory moved to MarketplaceHelpers


// retrieveSessionContext moved to MarketplaceHelpers


// getNormalizedMarketplaceConstraints moved to MarketplaceHelpers
/**
 * 📦 ACTION 1: Parse user intent strictly through the relational rules tables
 */
// processAndListProduct moved to tools/processAndListProduct.ts

/**
 * 🔍 ACTION 2: Search for products using hybrid semantic search + session context
 */
// searchProductsSemantically moved to tools/searchProductsSemantically.ts
/**
 * 📝 ACTION 3: Edit a product with strict ownership security enforcement
 */
// editProductContextually moved to tools/editProductContextually.ts

/**
 * 🎛️ MASTER CONTEXT-AWARE ROUTER (Updated with Memory)
 */
export async function handleUserMessage(userId: string, sessionId: string, userChatInput: string): Promise<string> {
  // 1. Retrieve hybrid memory context
  const memoryContext = await retrieveSessionContext(ctx, sessionId, userChatInput);

  // Ensure the user exists in the User table; create a minimal record if missing
  try {
    const existingUser = await ctx.prisma.user.findUnique({ where: { id: userId } });
    if (!existingUser) {
      await ctx.prisma.user.create({
        data: {
          id: userId,
          name: `User ${userId}`,
          email: `${userId}@example.local`,
          createdAt: new Date()
        }
      });
      console.log(`Created missing user record for id=${userId}`);
    }
  } catch (err) {
    console.warn('Warning: could not verify/create user record:', err);
  }

  // 2. Route intent with full memory context
  const intentPrompt = `You are an AI router for a marketplace assistant.
Analyze the user input and the prior conversation history to classify the user input into ONE intent:
- ADD_PRODUCT: User explicitly wants to sell, list, upload, or create a brand new product entry.
- EDIT_PRODUCT: User wants to change, modify, update, tweak, correct, or adjust details of a product discussed.
- SEARCH_PRODUCTS: User wants to browse, search, find, or view products available in the shop.
- PRODUCT_FOLLOWUP: User asks follow-up questions about a previously presented product (pricing, specs, compatibility, comparisons, deeper details).
- GENERAL_CHAT: User is greeting you, asking general market system logic, or chatting.

${memoryContext}

Current Conversation Product Target Context State Active: ${lastInteractedProductId ? "YES" : "NO"}
User Input: "${userChatInput}"

Respond ONLY with this JSON format: { "intent": "ADD_PRODUCT" | "EDIT_PRODUCT" | "SEARCH_PRODUCTS" | "PRODUCT_FOLLOWUP" | "GENERAL_CHAT" }`;

  const routeResponse = await ollama.chat({ model: 'llama3.2', messages: [{ role: 'user', content: intentPrompt }], format: 'json' });
  const { intent } = JSON.parse(routeResponse.message.content);
  console.log(`🔍 Intent Detected: ${intent}`);

  let botResponse = "";

  if (intent === 'ADD_PRODUCT') {
    const res = await processAndListProduct(ctx, userId, userChatInput);
    botResponse = res.message;
    if (res.productId) lastInteractedProductId = res.productId;
  } else if (intent === 'SEARCH_PRODUCTS') {
    const res = await searchProductsSemantically(ctx, userChatInput, memoryContext);
    botResponse = res.message;
    if (res.foundProductId) lastInteractedProductId = res.foundProductId;
  } else if (intent === 'PRODUCT_FOLLOWUP') {
    const res = await handleProductFollowup(ctx, userChatInput, lastInteractedProductId, memoryContext);
    botResponse = res.message;
    if (res.product && res.product.id) lastInteractedProductId = res.product.id;
  } else if (intent === 'EDIT_PRODUCT') {
    const res = await editProductContextually(ctx, userId, userChatInput, lastInteractedProductId);
    botResponse = res.message;
    if (res.newLastInteractedProductId !== undefined) lastInteractedProductId = res.newLastInteractedProductId;
  } else {
    // Fallback Chat utilizing full conversation memory
    const chatResponse = await ollama.chat({
      model: 'llama3.2',
      messages: [
        { role: 'system', content: `You are a helpful AI Agent operating a local vector marketplace.\n\nUse this session memory context to accurately handle follow-ups:\n${memoryContext}` },
        { role: 'user', content: userChatInput }
      ]
    });
    botResponse = `🤖 AI: ${chatResponse.message.content}`;
  }

  // 3. Save both turns to PostgreSQL session memory
  await saveMessageToMemory(ctx, sessionId, 'user', userChatInput);
  await saveMessageToMemory(ctx, sessionId, 'assistant', botResponse);

  return botResponse;
}

// ==========================================
// INTERACTIVE CONSOLE DRIVER TERMINAL LOOP
// ==========================================
async function main() {
  const activeSessionUserId = "1"; // User logged in as ID '1'
  const currentSessionId = "session_demo_123"; // Unique ID per user session

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });

  console.log("\n==========================================");
  console.log("🤖 Context, Memory & Security Aware AI Marketplace active!");
  console.log(`🔒 Operating under User ID: '1' | Session: '${currentSessionId}'`);
  console.log("==========================================\n");

  const askQuestion = () => {
    rl.question('\nYou: ', async (userInput) => {
      if (userInput.trim().toLowerCase() === 'exit') {
        rl.close();
        await prisma.$disconnect();
        await pool.end();
        return;
      }
      if (!userInput.trim()) { askQuestion(); return; }

      try {
        const responseText = await handleUserMessage(activeSessionUserId, currentSessionId, userInput);
        console.log(responseText);
      } catch (error) {
        console.error("\n❌ System Error:", error);
      }
      askQuestion();
    });
  };
  askQuestion();
}

// main();