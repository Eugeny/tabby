export interface AuthenticationFailure {
    partialSuccess?: boolean
    remainingMethods: string[]
}

export interface AuthenticationPlan<T> {
    remainingMethods: T[]
    allowedMethods: string[]
}

export function selectNextAuthMethod<T> (
    remainingMethods: readonly T[],
    allowedMethods: readonly string[],
    getAuthType: (method: T) => string,
): T|undefined {
    if (!allowedMethods.length) {
        return remainingMethods[0]
    }
    return remainingMethods.find(method => allowedMethods.includes(getAuthType(method)))
}

export function updateAuthPlanAfterFailure<T> (
    remainingMethods: readonly T[],
    failure: AuthenticationFailure,
    getAuthType: (method: T) => string,
    createPartialSuccessFallback: (authType: string) => T|null,
): AuthenticationPlan<T> {
    const updatedRemainingMethods = [...remainingMethods]
    const updatedAllowedMethods = [...failure.remainingMethods]

    if (failure.partialSuccess) {
        for (const authType of updatedAllowedMethods) {
            if (!updatedRemainingMethods.some(method => getAuthType(method) === authType)) {
                const fallback = createPartialSuccessFallback(authType)
                if (fallback) {
                    updatedRemainingMethods.push(fallback)
                }
            }
        }
    }

    return {
        remainingMethods: updatedRemainingMethods,
        allowedMethods: updatedAllowedMethods,
    }
}

export interface SelectedAgentKeyPlan {
    /** Offer the selected key through the agent. */
    trySelected: boolean
    /** Then let the agent offer all of its keys. */
    tryAllKeys: boolean
    /** Refuse to connect instead. */
    error?: 'no-selected-key'|'selected-key-not-held'
}

/**
 * Decides how agent auth uses the key selected in the profile.
 * `held` tells whether the agent holds that key, or is null when the agent could not be asked.
 * In strict mode no other agent key is ever offered.
 */
export function planSelectedAgentKey (strict: boolean, hasSelectedKey: boolean, held: boolean|null): SelectedAgentKeyPlan {
    if (strict && !hasSelectedKey) {
        return { trySelected: false, tryAllKeys: false, error: 'no-selected-key' }
    }
    if (strict && held === false) {
        return { trySelected: false, tryAllKeys: false, error: 'selected-key-not-held' }
    }
    return { trySelected: hasSelectedKey && held !== false, tryAllKeys: !strict }
}
