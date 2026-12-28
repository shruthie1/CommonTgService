import axios, { AxiosRequestConfig, AxiosResponse } from 'axios';
import { extractMessage, parseError } from './parseError';
import { sleep } from './common';
import { ChannelCategory } from '../components/bots/channel-category.enum';
import { tryGetBotsServiceInstance } from './bot.service.instance';
import { getApiKey } from './apiKey';
import type { RichNotificationInput } from './rich-message';

// Configuration types
interface RetryConfig {
  maxRetries: number;
  baseDelay: number;
  maxDelay: number;
  jitterFactor: number;
}

interface NotificationConfig {
  enabled: boolean;
  channelEnvVar: string;
  timeout: number;
}

// Default configurations
const DEFAULT_RETRY_CONFIG: RetryConfig = {
  maxRetries: 3,
  baseDelay: 500, // Start with 500ms
  maxDelay: 30000, // Cap at 30 seconds
  jitterFactor: 0.2, // Add up to 20% jitter
};

const DEFAULT_NOTIFICATION_CONFIG: NotificationConfig = {
  enabled: true,
  channelEnvVar: 'httpFailuresChannel',
  timeout: 5000,
};

/**
 * Sends error notifications to configured channels
 * @param prefix - Notification message prefix
 * @param errorDetails - Error details to include in notification
 * @param config - Notification configuration
 * @returns Promise that resolves when notification is sent
 */
async function notifyInternal(
  prefix: string,
  errorDetails: { message: any; status?: number },
  /* istanbul ignore next -- callers always pass a resolved notificationConfig; default is defensive */
  config: NotificationConfig = DEFAULT_NOTIFICATION_CONFIG,
): Promise<void> {
  if (!config.enabled) return;
  const originalPrefix = prefix;
  prefix = `${prefix} ${process.env.clientId}`;
  try {
    /* istanbul ignore next -- callers normalize message to a string before calling; non-string is a defensive fallback */
    const errorMessage =
      typeof errorDetails.message === 'string'
        ? errorDetails.message
        : JSON.stringify(errorDetails.message);

    const formattedMessage = errorMessage.includes('ETIMEDOUT')
      ? 'Connection timed out'
      : errorMessage.includes('ECONNREFUSED')
        ? 'Connection refused'
        : extractMessage(errorDetails?.message);

    console.error(`${prefix}\n${formattedMessage}`);
    if (errorDetails.status === 429) return;
    const notification: RichNotificationInput = {
      severity: /^successfully/i.test(originalPrefix) ? 'success' : 'error',
      title: originalPrefix,
      fields: [{ label: 'Status', value: errorDetails.status, code: false }],
      details: formattedMessage,
      detailsTitle: 'Error message',
    };

    try {
      // Best-effort: if BotsService isn't wired yet (e.g. early startup, before
      // BotsModule.onModuleInit), short-circuit instead of throwing + spamming.
      const botsService = tryGetBotsServiceInstance();
      if (!botsService) return;
      await botsService.sendMessageByCategory(
        ChannelCategory.HTTP_FAILURES,
        notification,
      );
    } catch (error) {
      /* istanbul ignore next -- error-shape fallback chain for the notification-send failure log */
      console.error(
        'Failed to send notification:',
        error.response?.data || error.message || error.code,
      );
    }
  } catch (error) {
    /* istanbul ignore next -- outer defensive catch; inner logic is already self-guarding */
    console.error(
      'Error in notification process:',
      error.response?.data || error.message || error.code,
    );
  }
}

/**
 * Common network errors that should trigger retries
 *
 * ERR_CANCELED is included because the only thing that ever calls `controller.abort()` in this
 * module is our own per-attempt timeout (see the `setTimeout(() => controller.abort(), ...)`
 * above) — nothing here exposes the controller to a caller who might cancel for an unrelated
 * reason. So a canceled request IS a timeout, just reported by axios under a different error
 * code/message ("canceled"/ERR_CANCELED) than ECONNABORTED. Before this was added, every abort
 * fell through `shouldRetry` as non-retryable and failed permanently on attempt 0, discarding the
 * entire point of the retry loop for exactly the failure it exists to survive. Observed in
 * production (cms, 2026-08): dozens of `host: api.telegram.org ... :: canceled` failures per hour,
 * every one of them dying at "Attempt 0 failed" with 3 configured retries never used.
 */
const RETRYABLE_NETWORK_ERRORS = [
  'ETIMEDOUT',
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'ERR_NETWORK',
  'ERR_BAD_RESPONSE',
  'ERR_CANCELED',
  'EHOSTUNREACH',
  'ENETUNREACH',
];

/**
 * HTTP status codes that should trigger retries
 */
const RETRYABLE_STATUS_CODES = [408, 500, 502, 503, 504];

/**
 * Determines if an error should trigger a retry
 * @param error - The axios error
 * @param parsedError - Parsed error with status code
 * @returns boolean indicating whether to retry the request
 */
function shouldRetry(error: unknown, parsedError: { status: number }): boolean {
  if (axios.isAxiosError(error)) {
    if (error.code && RETRYABLE_NETWORK_ERRORS.includes(error.code)) {
      return true;
    }

    if (error.message?.toLowerCase().includes('timeout')) {
      return true;
    }
  }

  return RETRYABLE_STATUS_CODES.includes(parsedError.status);
}

/**
 * Calculates backoff time for retry attempts
 * @param attempt - Current attempt number (0-based)
 * @param config - Retry configuration
 * @returns Delay in milliseconds before next retry
 */
function calculateBackoff(
  attempt: number,
  /* istanbul ignore next -- callers always pass retryConfig; default is defensive */
  config: RetryConfig = DEFAULT_RETRY_CONFIG,
): number {
  const base = Math.min(
    config.baseDelay * Math.pow(2, attempt),
    config.maxDelay,
  );
  const jitter = Math.random() * (base * config.jitterFactor);
  return Math.floor(base + jitter);
}

/**
 * Makes a request through a bypass service when regular requests fail with certain errors
 * @param url - Target URL
 * @param options - Request options
 * @returns Axios response from bypass service
 */
async function makeBypassRequest(
  url: string,
  options: AxiosRequestConfig & { bypassUrl?: string },
): Promise<AxiosResponse> {
  const bypassUrl = options.bypassUrl || process.env.bypassURL || '';

  if (!bypassUrl) {
    throw new Error('Bypass URL is not provided');
  }

  const finalBypassUrl = bypassUrl.startsWith('http')
    ? bypassUrl
    : 'https://ums.paidgirls.site/execute-request'; // ums (VM1), not cms itself: a bypass must leave from another IP

  const bypassAxios = axios.create({
    responseType: options.responseType || 'json',
    maxContentLength: Infinity,
    maxBodyLength: Infinity,
    /* istanbul ignore next -- options.timeout is always set before bypass runs; fallback is defensive */
    timeout: options.timeout || 30000,
  });

  const response = await bypassAxios.post(
    finalBypassUrl,
    {
      url,
      method: options.method,
      headers: options.headers,
      data: options.data,
      params: options.params,
      responseType: options.responseType,
      timeout: options.timeout,
      followRedirects: options.maxRedirects !== 0,
      maxRedirects: options.maxRedirects,
    },
    {
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': getApiKey(),
        ...options.headers,
      },
    },
  );

  // Axios permits non-string header values, while media-type matching is string-only.
  const contentType = String(response?.headers?.['content-type'] ?? '').toLowerCase();

  // Handle binary responses
  if (
    response &&
    (options.responseType === 'arraybuffer' ||
      contentType.includes('application/octet-stream') ||
      contentType.includes('image/') ||
      contentType.includes('audio/') ||
      contentType.includes('video/') ||
      contentType.includes('application/pdf'))
  ) {
    response.data = Buffer.from(response.data);
  }

  return response;
}

/**
 * Parses a URL and extracts host and endpoint information
 * @param url - URL to parse
 * @returns Object containing host and endpoint
 */
function parseUrl(url: string): { host: string; endpoint: string } | null {
  /* istanbul ignore next -- callers already reject falsy/non-string urls before reaching here; defensive */
  if (!url || typeof url !== 'string') {
    return null;
  }

  try {
    const parsedUrl = new URL(url);
    // Routes and query values can contain bot tokens, recipient IDs, and message text.
    // Keep enough route context for diagnostics without persisting request secrets.
    const safePathname = parsedUrl.pathname.replace(
      /\/bot[^/]+(?=\/|$)/i,
      '/bot[REDACTED]',
    );
    return {
      host: parsedUrl.host,
      endpoint: `${safePathname}${parsedUrl.search ? '?[REDACTED]' : ''}`,
    };
  } catch (error) {
    return null;
  }
}

function formatUrlForDiagnostics(url: string): string {
  const parsedUrl = parseUrl(url);
  return parsedUrl ? `${parsedUrl.host}${parsedUrl.endpoint}` : '[invalid URL]';
}

/** Bot API URLs embed an account credential in their path and must never leave this process. */
function isTelegramBotApiUrl(url: string): boolean {
  try {
    const parsedUrl = new URL(url);
    return parsedUrl.hostname.toLowerCase() === 'api.telegram.org'
      && /^\/bot[^/]+(?:\/|$)/i.test(parsedUrl.pathname);
  } catch {
    return false;
  }
}

/**
 * Extended options for fetch requests
 */
interface FetchWithTimeoutOptions extends AxiosRequestConfig {
  bypassUrl?: string;
  retryConfig?: Partial<RetryConfig>;
  notificationConfig?: Partial<NotificationConfig>;
}

/**
 * Makes HTTP requests with timeout handling and retry logic
 * @param url - Target URL
 * @param options - Request options with custom extensions
 * @returns Promise resolving to Axios response or undefined if all retries fail
 */
export async function fetchWithTimeout(
  url: string,
  options: FetchWithTimeoutOptions = {},
  maxRetries?: number, // Kept for backward compatibility
): Promise<AxiosResponse | undefined> {
  console.log(`Fetching request: ${formatUrlForDiagnostics(url)} method=${options.method || 'GET'}`);
  // Input validation
  if (!url) {
    console.error('URL is empty');
    return undefined;
  }

  // Merge default and custom configurations
  const retryConfig: RetryConfig = {
    ...DEFAULT_RETRY_CONFIG,
    ...options.retryConfig,
    maxRetries:
      maxRetries !== undefined
        ? maxRetries
        : options.retryConfig?.maxRetries ?? DEFAULT_RETRY_CONFIG.maxRetries,
  };

  const notificationConfig: NotificationConfig = {
    ...DEFAULT_NOTIFICATION_CONFIG,
    ...options.notificationConfig,
  };

  // Initialize request options with defaults
  options.timeout = options.timeout || 30000;
  options.method = options.method || 'GET';

  // Parse URL for error reporting
  const urlInfo = parseUrl(url);
  if (!urlInfo) {
    console.error('Invalid URL');
    return undefined;
  }

  const { host, endpoint } = urlInfo;
  /* istanbul ignore next -- clientId is set in test/runtime env; fallback is defensive */
  const clientId = process.env.clientId || 'UnknownClient';

  // Main retry loop
  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= retryConfig.maxRetries; attempt++) {
    // Create controller for this attempt
    const controller = new AbortController();
    const currentTimeout = options.timeout + attempt * 5000;

    // Set up timeout to abort the request if it takes too long
    const timeoutId = setTimeout(() => {
      try {
        controller.abort();
      } catch (abortError) {
        console.error('Error during abort:', abortError);
      }
    }, currentTimeout);

    try {
      // Make the request
      const response = await axios({
        ...options,
        url,
        signal: controller.signal,
        maxRedirects: options.maxRedirects ?? 5,
        timeout: currentTimeout,
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': getApiKey(),
          ...options.headers,
        },
      });

      // Success! Clean up and return response
      clearTimeout(timeoutId);
      return response;
    } catch (error) {
      // Clean up timeout
      clearTimeout(timeoutId);

      // Process error and determine if retry is needed
      lastError = error instanceof Error ? error : new Error(String(error));

      // Try to parse the error for better handling
      let parsedError;
      try {
        parsedError = parseError(
          error,
          `host: ${host} endpoint: ${endpoint}`,
          false,
        );
      } catch (parseErrorError) {
        console.error('Error in parseError:', parseErrorError);
        parsedError = {
          status: 500,
          message: String(error),
          error: 'ParseError',
        };
      }

      // Extract message for notifications. parsedError.message is not guaranteed
      // to be a string (upstream APIs can surface structured error objects), so
      // normalize it before any string operations (.includes/.slice) downstream.
      const message =
        typeof parsedError.message === 'string'
          ? parsedError.message
          : JSON.stringify(parsedError.message);

      // Check if it's a timeout. ERR_CANCELED is included for the same reason it is in
      // RETRYABLE_NETWORK_ERRORS above: the only abort() call in this module is our own
      // per-attempt timeout, so a cancellation here always means the request timed out.
      const isTimeout =
        axios.isAxiosError(error) &&
        (error.code === 'ECONNABORTED' ||
          error.code === 'ERR_CANCELED' ||
          message.includes('timeout') ||
          parsedError.status === 408);

      // Handle 403/495 with bypass
      if ((parsedError.status === 403 || parsedError.status === 495) && !isTelegramBotApiUrl(url)) {
        try {
          const bypassResponse = await makeBypassRequest(url, options);
          if (bypassResponse) {
            await notifyInternal(
              `Successfully Bypassed the request`,
              { message: `${clientId} host=${host}\nendpoint=${endpoint}` },
              notificationConfig,
            );
            return bypassResponse;
          }
        } catch (bypassError) {
          let errorDetails;
          try {
            const bypassParsedError = parseError(
              bypassError,
              `host: ${host} endpoint: ${endpoint}`,
              false,
            );
            errorDetails = extractMessage(bypassParsedError);
          } catch (extractBypassError) {
            console.error(
              'Error extracting bypass error message:',
              extractBypassError,
            );
            errorDetails = String(bypassError);
          }

          await notifyInternal(
            `Bypass attempt failed`,
            {
              message: `host=${host}\nendpoint=${endpoint}\n${`msg: ${errorDetails.slice(0, 150)}\nURL: ${host}${endpoint}`}`,
            },
            notificationConfig,
          );
        }
      } else {
        // Notify about the error
        if (isTimeout) {
          await notifyInternal(
            `Request timeout on attempt ${attempt}`,
            {
              message: `${clientId} host=${host}\nendpoint=${endpoint}\ntimeout=${options.timeout}ms`,
              status: 408,
            },
            notificationConfig,
          );
        } else {
          await notifyInternal(
            `Attempt ${attempt} failed`,
            {
              message: `${clientId} host=${host}\nendpoint=${endpoint}\n${`mgs: ${message.slice(0, 150)}`}`,
              status: parsedError.status,
            },
            notificationConfig,
          );
        }
      }

      // Check if we should retry
      if (attempt < retryConfig.maxRetries && shouldRetry(error, parsedError)) {
        const delay = calculateBackoff(attempt, retryConfig);
        console.log(
          `Retrying request (${attempt + 1}/${retryConfig.maxRetries}) after ${delay}ms`,
        );
        await sleep(delay);
        continue;
      }

      // Either this was the last attempt or the error is not retryable —
      // stop looping. (Previously, a non-retryable error with attempts
      // remaining would fall through and silently retry without backoff,
      // ignoring shouldRetry().)
      break;
    }
  }

  // If we get here, all retries failed
  try {
    let errorData;
    try {
      /* istanbul ignore else -- the retry loop always assigns lastError before exiting, so the else is defensive only */
      if (lastError) {
        const parsedLastError = parseError(
          lastError,
          `${clientId} host: ${host} endpoint: ${endpoint}`,
          false,
        );
        errorData = extractMessage(parsedLastError);
      } else {
        errorData = 'Unknown error';
      }
    } catch (extractLastError) {
      console.error('Error extracting last error:', extractLastError);
      /* istanbul ignore next -- String() always yields a non-empty value here; fallback is defensive */
      errorData = String(lastError) || 'Unknown error';
    }

    await notifyInternal(
      `All ${retryConfig.maxRetries} retries exhausted`,
      { message: `${errorData.slice(0, 150)}` },
      notificationConfig,
    );
  } /* istanbul ignore next -- notifyInternal is fully self-catching and never throws; this is defense-in-depth */ catch (finalError) {
    console.error('Failed to send final error notification:', finalError);
  }

  // Return undefined to indicate failure
  return undefined;
}
