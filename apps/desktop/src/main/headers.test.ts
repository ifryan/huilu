import { describe, expect, it } from 'vitest'
import { CODING_PLAN_BASE_URL, CODING_PLAN_HEADERS } from '@huilu/app-shell/lib/coding-plan'
import { requestHeaders, responseHeaders } from './headers'

describe('provider response headers', () => {
  it('replaces a denied preflight and echoes only the requested headers', () => {
    const { requested } = requestHeaders(
      'https://example.test/v1',
      {
        'Access-Control-Request-Headers': 'authorization,x-dashscope-async,content-type',
      },
      { providerId: '', configs: {} },
    )
    const result = responseHeaders(
      { 'access-CONTROL-allow-origin': ['*'], 'Access-Control-Max-Age': ['30'] },
      'app://huilu',
      true,
      requested,
    )
    expect(result.statusLine).toBe('HTTP/1.1 204 No Content')
    expect(result.responseHeaders).toMatchObject({
      'Access-Control-Allow-Origin': ['app://huilu'],
      'Access-Control-Allow-Headers': ['authorization,x-dashscope-async,content-type'],
      'Access-Control-Expose-Headers': ['*'],
    })
    expect(result.responseHeaders).not.toHaveProperty('access-CONTROL-allow-origin')
    expect(result.responseHeaders).not.toHaveProperty('Access-Control-Max-Age')
  })

  it('keeps the original status and unrelated headers for service errors', () => {
    const result = responseHeaders({ 'Retry-After': ['3'] }, 'http://localhost:5173', false)
    expect(result).not.toHaveProperty('statusLine')
    expect(result.responseHeaders['Retry-After']).toEqual(['3'])
    expect(result.responseHeaders['Access-Control-Allow-Origin']).toEqual(['http://localhost:5173'])
    expect(result.responseHeaders).not.toHaveProperty('Access-Control-Allow-Headers')
  })
})

describe('GLM Coding Plan', () => {
  const llm = (clientHeaders?: string) => ({
    providerId: 'openai-compatible',
    configs: {
      'openai-compatible': {
        preset: 'glmCodingPlan',
        baseUrl: CODING_PLAN_BASE_URL + '/',
        clientHeaders,
      },
    },
  })
  const url = CODING_PLAN_BASE_URL + '/chat/completions'
  const headers = { 'User-Agent': 'HuiLu', 'X-App': 'default', Accept: 'application/json' }

  it('replaces existing header names case-insensitively when selected', () => {
    expect(requestHeaders(url, headers, llm()).headers).toEqual({
      ...CODING_PLAN_HEADERS,
      Accept: 'application/json',
    })
  })

  it('leaves disabled, unrelated and similar endpoints alone', () => {
    expect(requestHeaders(url, headers, llm('off')).headers).toEqual(headers)
    expect(requestHeaders(url, headers, { ...llm(), providerId: 'other' }).headers).toEqual(headers)
    expect(requestHeaders(CODING_PLAN_BASE_URL + 'x/chat', headers, llm()).headers).toEqual(headers)
    expect(requestHeaders('https://example.test/', headers, llm()).headers).toEqual(headers)
  })
})
