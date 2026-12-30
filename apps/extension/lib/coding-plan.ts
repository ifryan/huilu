import type { ProviderSettings } from './provider-settings'
import {
  CODING_PLAN_BASE_URL,
  CODING_PLAN_HEADERS,
  codingPlanHeadersEnabled,
} from '@huilu/app-shell/lib/coding-plan'

export * from '@huilu/app-shell/lib/coding-plan'

/** 本插件只使用这一个会话规则 ID */
export const CODING_PLAN_RULE_ID = 1

/** chrome.declarativeNetRequest.Rule 中用到的部分 */
export interface HeaderRule {
  id: number
  priority: number
  action: {
    type: 'modifyHeaders'
    requestHeaders: { header: string; operation: 'set'; value: string }[]
  }
  condition: {
    urlFilter: string
    initiatorDomains: string[]
    resourceTypes: 'xmlhttprequest'[]
  }
}

/**
 * 需要的会话规则：只匹配本插件（initiator 为插件自身）发起的 fetch / XHR，
 * 且 URL 以 Coding Plan 端点路径开头；不含 Authorization / Key。未启用时为空
 */
export function codingPlanRules(llm: ProviderSettings, extensionId: string): HeaderRule[] {
  if (!codingPlanHeadersEnabled(llm)) return []
  return [
    {
      id: CODING_PLAN_RULE_ID,
      priority: 1,
      action: {
        type: 'modifyHeaders',
        requestHeaders: Object.entries(CODING_PLAN_HEADERS).map(([header, value]) => ({
          header,
          operation: 'set',
          value,
        })),
      },
      condition: {
        // | 锚定开头，末尾的 / 保证不会匹配到 /v4x 之类的其他路径
        urlFilter: `|${CODING_PLAN_BASE_URL}/`,
        initiatorDomains: [extensionId],
        resourceTypes: ['xmlhttprequest'],
      },
    },
  ]
}
