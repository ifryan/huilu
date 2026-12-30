import {
  CODING_PLAN_BASE_URL,
  CODING_PLAN_HEADERS,
  codingPlanHeadersEnabled,
} from '@huilu/app-shell/lib/coding-plan'
import type { ProviderSettings } from '@huilu/app-shell/lib/provider-settings'

export function requestHeaders(
  url: string,
  headers: Record<string, string>,
  llm: ProviderSettings,
) {
  const requested = Object.entries(headers).find(
    ([name]) => name.toLowerCase() === 'access-control-request-headers',
  )?.[1]
  if (!url.startsWith(CODING_PLAN_BASE_URL + '/') || !codingPlanHeadersEnabled(llm))
    return { headers, requested }
  const next = Object.fromEntries(
    Object.entries(headers).filter(
      ([key]) => !Object.hasOwn(CODING_PLAN_HEADERS, key.toLowerCase()),
    ),
  )
  return { headers: { ...next, ...CODING_PLAN_HEADERS }, requested }
}

export function responseHeaders(
  headers: Record<string, string[]>,
  origin: string,
  preflight: boolean,
  requested?: string,
) {
  const next = Object.fromEntries(
    Object.entries(headers).filter(([name]) => !name.toLowerCase().startsWith('access-control-')),
  )
  next['Access-Control-Allow-Origin'] = [origin]
  next['Access-Control-Allow-Methods'] = ['GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS']
  next['Access-Control-Expose-Headers'] = ['*']
  if (requested) next['Access-Control-Allow-Headers'] = [requested]
  if (!preflight) return { responseHeaders: next }
  return { responseHeaders: next, statusLine: 'HTTP/1.1 204 No Content' }
}
