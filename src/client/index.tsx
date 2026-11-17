/** 浏览器半身：Marvis 卡片挂在 Plugin configuration 里。 */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-settings-plugins/client'
import type {} from '@deepseek-ai/dsh-client-locale/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import type {} from '@deepseek-ai/dsh-client-ui-renderer/client'
import { MarvisCard } from './MarvisCard.tsx'

/** 卡片对外导出：`dsh-connect-hub` 通过 `dsh.client.external` + `require` 复用它 */
export { MarvisCard } from './MarvisCard.tsx'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'plugins.bundle.config': {
      kind: 'keyed'
      scope: 'root'
      owner: { children?: never }
    }
  }
}

export const name = 'dsh-marvis-connect-client'
export const inject = ['slots']

export function apply(ctx: ClientContext): void {
  try {
    ctx.slots.inject('plugins.bundle.config', () =>
      ctx.slots.register(
        {
          name: 'plugins.bundle.config',
          key: 'dsh-marvis-connect',
        },
        () => <MarvisCard />,
      ),
    )
  } catch (error: unknown) {
    console.error('[dsh-marvis-connect] client card failed to load:', error)
  }
}
