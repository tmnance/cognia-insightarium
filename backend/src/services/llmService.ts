/**
 * LLM Service - Generic OpenAI-compatible chat completions client
 *
 * Works with OpenRouter, Ollama, Groq, OpenAI, and any provider that supports
 * the OpenAI chat completions API format.
 */

import axios from 'axios';
import { config } from '../config/env';
import { logger } from '../utils/logger';

export type ChatContentPart =
  | { type: 'text'; text: string }
  | { type: 'image_url'; image_url: { url: string } };

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string | ChatContentPart[];
}

export interface LlmTarget {
  apiBaseUrl: string;
  apiKey: string;
  model: string;
}

export interface ChatCompletionOptions {
  maxTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  target?: LlmTarget;
}

/**
 * Check if the LLM is properly configured for direct API calls
 */
export function isLLMConfigured(): boolean {
  const { llm } = config;
  if (!llm.enabled) return false;
  if (!llm.apiBaseUrl?.trim()) return false;
  if (!llm.model?.trim()) return false;
  // Ollama and some local providers don't require an API key
  if (llm.apiBaseUrl.includes('localhost') || llm.apiBaseUrl.includes('127.0.0.1')) {
    return true;
  }
  return !!llm.apiKey?.trim();
}

export function isLlmTargetConfigured(target: LlmTarget): boolean {
  if (!target.apiBaseUrl?.trim() || !target.model?.trim()) return false;
  if (target.apiBaseUrl.includes('localhost') || target.apiBaseUrl.includes('127.0.0.1')) return true;
  return !!target.apiKey?.trim();
}

/** Image reading uses LLM_VISION_* when that target is configured, and the tagging model otherwise. */
export function visionLlmTarget(): LlmTarget | null {
  const { llm } = config;
  if (isLlmTargetConfigured(llm.vision)) return llm.vision;
  if (!isLLMConfigured()) return null;
  return { apiBaseUrl: llm.apiBaseUrl, apiKey: llm.apiKey, model: llm.model };
}

/**
 * Send a chat completion request to the configured LLM
 */
function completionText(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object' && 'text' in part && typeof (part as { text?: unknown }).text === 'string') {
        return (part as { text: string }).text;
      }
      return '';
    })
    .join('')
    .trim();
}

export async function chatCompletion(
  messages: ChatMessage[],
  options?: ChatCompletionOptions
): Promise<string> {
  const { llm } = config;
  const target: LlmTarget = options?.target ?? {
    apiBaseUrl: llm.apiBaseUrl,
    apiKey: llm.apiKey,
    model: llm.model,
  };
  if (!options?.target && !isLLMConfigured()) {
    throw new Error(
      'LLM is not configured. Set LLM_ENABLED=true, LLM_API_BASE_URL, LLM_MODEL, and LLM_API_KEY in .env'
    );
  }
  if (!isLlmTargetConfigured(target)) {
    throw new Error(
      'LLM is not configured. Set LLM_ENABLED=true, LLM_API_BASE_URL, LLM_MODEL, and LLM_API_KEY in .env'
    );
  }

  const url = `${target.apiBaseUrl.replace(/\/$/, '')}/chat/completions`;
  const timeoutMs = options?.timeoutMs ?? 120_000;

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  };
  if (target.apiKey) {
    headers['Authorization'] = `Bearer ${target.apiKey}`;
  }

  const body = {
    model: target.model,
    messages,
    max_tokens: options?.maxTokens ?? llm.maxTokens,
    temperature: options?.temperature ?? llm.temperature,
  };

  logger.info('Calling LLM chat completion', {
    model: target.model,
    messageCount: messages.length,
    timeoutMs,
  });

  try {
    const response = await axios.post(url, body, {
      headers,
      timeout: timeoutMs,
      validateStatus: (status) => status >= 200 && status < 300,
    });

    const content = response.data?.choices?.[0]?.message?.content;
    const text = completionText(content);
    if (!text) {
      throw new Error(
        `Unexpected LLM response format: ${JSON.stringify(response.data).slice(0, 200)}`
      );
    }

    return text;
  } catch (error) {
    if (axios.isAxiosError(error)) {
      const status = error.response?.status;
      const data = error.response?.data;
      const message =
        typeof data?.error?.message === 'string'
          ? data.error.message
          : typeof data?.error === 'string'
            ? data.error
            : error.message;
      logger.error('LLM API error', {
        status,
        message,
        url: error.config?.url,
      });
      throw new Error(`LLM API error: ${message}`);
    }
    throw error;
  }
}
