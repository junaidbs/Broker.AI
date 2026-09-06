import ollama from 'ollama';
import { GoogleGenAI } from '@google/genai';

export type LLMProvider = 'gemini' | 'ollama';

export interface GenerateOptions {
  systemPrompt?: string;
  temperature?: number;
  jsonMode?: boolean;
}

export interface LLMService {
  provider: LLMProvider;
  generateText(prompt: string, options?: GenerateOptions): Promise<string>;
}

export function createLLMClient(provider: LLMProvider = (process.env.LLM_PROVIDER as LLMProvider) || 'gemini'): LLMService {
  const geminiAi = new GoogleGenAI();
  const GEMINI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const OLLAMA_MODEL = process.env.OLLAMA_MODEL || 'llama3.2';

  return {
    provider,
    async generateText(prompt: string, options?: GenerateOptions): Promise<string> {
      if (provider === 'gemini') {
        const response = await geminiAi.models.generateContent({
          model: GEMINI_MODEL,
          contents: prompt,
          config: {
            systemInstruction: options?.systemPrompt,
            temperature: options?.temperature,
            responseMimeType: options?.jsonMode ? 'application/json' : undefined,
          },
        });
        return response.text?.trim() || '';
      }

      // Ollama Provider
      const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
      if (options?.systemPrompt) {
        messages.push({ role: 'system', content: options.systemPrompt });
      }
      messages.push({ role: 'user', content: prompt });

      const response = await ollama.chat({
        model: OLLAMA_MODEL,
        messages,
        format: options?.jsonMode ? 'json' : undefined,
        options: {
          temperature: options?.temperature,
        },
      });

      return response.message.content.trim();
    },
  };
}