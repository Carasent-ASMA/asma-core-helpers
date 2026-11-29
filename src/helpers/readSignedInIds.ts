import { realWindow } from './getSubdomain.js'

/** The signed-in user and tenant ids from the shell's auth bindings, or `undefined` while either is unknown. */
export function readSignedInIds(win: Window = realWindow): { userId: string; customerId: string } | undefined {
    try {
        const metadata = win.__ASMA__SHELL__?.auth_bindings?.getMetadata()
        // The shell fills these from a server response, so check them at runtime, whatever the types promise.
        const userId: unknown = metadata?.user_id
        const customerId: unknown = metadata?.customer_id

        if (typeof userId !== 'string' || userId === '' || typeof customerId !== 'string' || customerId === '') {
            return undefined
        }

        return { userId, customerId }
    } catch {
        return undefined
    }
}
