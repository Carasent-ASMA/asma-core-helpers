import type { AdvocaTabBarMetadata, ITherapistOrSuperUserJwtClaims } from 'asma-types'
import type { SharedContextController } from '../context/context.types.js'

/** Host-only opt-in; authentication responses invalidate, never publish ready context. */
export type GenerateSrvAuthBindingsOptions = { sharedContext?: SharedContextController }
type IOpenreplay = {
    enable: boolean
    block: boolean
    live_assist: boolean
    graphql: boolean
    mobx: boolean
    profiler: boolean
    advoca: boolean
}

export type ISrvUrls = Record<'ao_wrapper' | 'connector' | 'onlyoffice', string>

type IOverviews = {
    name: string
    app_context: 'ADVOCA' | 'JOURNAL_ME' | 'JOURNAL_RECIPIENT'
    overview_widgets: {
        widget: string
        variation: string
        order: number
        settings: {
            amount_of_rows: number
            status: string
        }
        name: string | null
        description: string | null
    }[]
}[]

type IPrivacyPolicy = {
    content_en: string | null
    content_no: string | null
    monitoring_content_en: string | null
    monitoring_content_no: string | null
}

export type ICheckSigninTransformedOptions<IFeaturesArr extends string> = Omit<
    ICheckSigninOptions<IFeaturesArr>,
    'features'
> & {
    features: Set<IFeaturesArr>
}

export type ICheckSigninOptions<IFeaturesArr extends string> = Pick<
    ITherapistOrSuperUserJwtClaims<'admin' | 'super_user' | 'therapist' | 'recipient'>,
    //| 'user_id' // Made optional
    //| 'brukerBrukerNavn' // Made optional
    | 'journal_user_id'
    // | 'identity' // Made optional
    | 'customer_id' // old is id
    | 'journal' // old is connector
    | 'srv_urls'
    //| 'isTeamLeader' // do i need before first step?
    | 'exp'
> & {
    srv_urls: ISrvUrls
    customer_name?: string
    user_name?: string
    openreplay?: IOpenreplay
    default_app_versions?: Record<string, string>
    /**
     * @deprecated shall be replaced by features
     */
    isTeamLeader?: boolean
    overviews?: IOverviews
    device_authorized?: boolean
    theme?: string
    features?: IFeaturesArr[]
    user_id?: string // Made optional
    brukerBrukerNavn?: string // Made optional
    user_role?: 'super_user' | 'therapist' | 'recipient'
    journal_role?: string
    /** @info when expires epoch in secs ex: 1725898034*/
    iat?: number
    /** @info when expires epoch in secs ex: 1725898034*/
    exp?: number
    /** @info validity in minute eg: 30 (valid 30 minutes)*/
    vt?: number
    region?: string
    identity?: string
    access_level?: 1 | 2 | 3 | 4
    advoca_info_link?: string
    /** @info only for anonymous */
    privacy_policy?: IPrivacyPolicy
    device?: 'TRUSTED' | 'UNTRUSTED'
    step2_active_options?: {
        email?: true
        sms?: true
        webauthn?: true
        webauthn_register?: true
    }
    has_wards?: true
    legal_guardian?: {
        journal_user_id: string
        full_name: string
        phone_nr: string | null
        pnr: string
        /**
         * Trusted optional guardian platform id from Auth (ASMA-8342). Absent on a legacy or unproven
         * supplier; never infer it from `pnr`, a name or the legacy `<id>:<name>` string.
         */
        user_id?: string
    }
    of_max_connections?: number
    of_connections_per_user?: number
    /**
     * Ad Voca mobile TabBar configuration (ASMA-8221 / TB-16a). Optional on purpose: a missing
     * `tabbar` means a legacy/incompatible producer and the consumer keeps legacy navigation.
     * A compatible producer always sends it — `destinationIds: null` is "no customer config"
     * (computed promotion), `[]` is an explicit Home+Menu-only choice.
     */
    tabbar?: AdvocaTabBarMetadata
}
