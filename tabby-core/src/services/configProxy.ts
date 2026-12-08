import deepClone from 'clone-deep'
import deepEqual from 'deep-equal'

function isStructuralMember (v): v is AnyRec {
    return v instanceof Object && !(v instanceof Array) &&
        Object.keys(v).length > 0 && !v.__nonStructural
}

function isNonStructuralObjectMember (v): boolean {
    return v instanceof Object && (v instanceof Array || v.__nonStructural)
}

function wrapCopyOnWrite<O extends object> (target: O, onMutate: () => void): O {
    let materialized = false
    const childProxies = new WeakMap<object, object>()

    const materialize = () => {
        if (!materialized) {
            materialized = true
            onMutate()
        }
    }

    const wrap = <V extends object>(obj: V): V => {
        const existing = childProxies.get(obj)
        if (existing) {
            return existing as V
        }
        const proxy = new Proxy(obj, {
            get (t, prop, receiver) {
                const value: unknown = Reflect.get(t, prop, t)
                if (typeof value === 'function') {
                    return function (this: any, ...args: any[]) {
                        const thisArg = this === receiver ? proxy : this
                        return value.apply(thisArg, args)
                    }
                }
                if (!materialized && value !== null && typeof value === 'object') {
                    return wrap(value)
                }
                return value
            },
            set (t, prop, value) {
                materialize()
                return Reflect.set(t, prop, value, t)
            },
            deleteProperty (t, prop) {
                materialize()
                return Reflect.deleteProperty(t, prop)
            },
            defineProperty (t, prop, descriptor) {
                materialize()
                return Reflect.defineProperty(t, prop, descriptor)
            },
            setPrototypeOf (t, proto) {
                materialize()
                return Reflect.setPrototypeOf(t, proto)
            },
        })
        childProxies.set(obj, proxy)
        return proxy
    }

    return wrap(target)
}

// eslint-disable-next-line @typescript-eslint/no-type-alias
type AnyRec = Record<string, any>

// eslint-disable-next-line @typescript-eslint/no-type-alias
type IsRecord<T> = T extends object
    // eslint-disable-next-line @typescript-eslint/ban-types
    ? (T extends Function ? false : true)
    : false

// eslint-disable-next-line @typescript-eslint/no-type-alias
export type ProxifiedConfig<T extends AnyRec> = {
    [K in keyof T]:
    IsRecord<T[K]> extends true
        ? ProxifiedConfig<T[K]>   // structural -> nested proxy
        : T[K];                        // leaf -> original type
}

// eslint-disable-next-line @typescript-eslint/no-type-alias
export type FullyDefined<T> = T extends object
    ? { [K in keyof T]-?: FullyDefined<T[K]> }
    : T

/** @hidden */
// eslint-disable-next-line @typescript-eslint/no-unsafe-declaration-merging
export class ConfigProxy<T extends AnyRec> {
    constructor (real: Partial<T>, defaults: T, onAttach?: () => void) {
        const defaultProxies = new Map<keyof T, any>()

        for (const key in defaults) {
            if (isStructuralMember(defaults[key])) {
                const childReal = real[key] ?? ({} as any)
                const proxy = new ConfigProxy(childReal, defaults[key], () => {
                    if (!real[key]) {
                        real[key] = childReal
                    }
                    onAttach?.()
                })
                Object.defineProperty(
                    this,
                    key,
                    {
                        enumerable: true,
                        configurable: false,
                        get: () => proxy,
                    },
                )
            } else {
                Object.defineProperty(
                    this,
                    key,
                    {
                        enumerable: true,
                        configurable: false,
                        get: () => this.__getValue(key),
                        set: (value) => {
                            this.__setValue(key, value)
                        },
                    },
                )
            }
        }

        this.__getValue = (key: keyof T) => { // eslint-disable-line @typescript-eslint/unbound-method
            if (real[key] !== undefined) {
                return real[key]
            } else {
                if (isNonStructuralObjectMember(defaults[key])) {
                    if (!defaultProxies.has(key)) {
                        const fallback = this.__getDefault(key)
                        const cowProxy = wrapCopyOnWrite(fallback, () => {
                            if (defaultProxies.get(key) === cowProxy) {
                                defaultProxies.delete(key)
                                onAttach?.()
                                real[key] = fallback
                            }
                        })
                        defaultProxies.set(key, cowProxy)
                    }
                    return defaultProxies.get(key)
                }
                return this.__getDefault(key)
            }
        }

        this.__getDefault = (key: keyof T) => { // eslint-disable-line @typescript-eslint/unbound-method
            const val = deepClone(defaults[key])
            if (isNonStructuralObjectMember(val)) {
                delete val.__nonStructural
            }
            return val
        }

        this.__setDefaults = (newDefaults: T) => { // eslint-disable-line @typescript-eslint/unbound-method
            defaultProxies.clear()
            for (const key in defaults) {
                if (isStructuralMember(defaults[key]) && isStructuralMember(newDefaults[key])) {
                    (this as any)[key].__setDefaults(newDefaults[key])
                }
            }
            defaults = newDefaults
        }

        this.__setValue = (key: keyof T, value: any) => { // eslint-disable-line @typescript-eslint/unbound-method
            defaultProxies.delete(key)
            if (deepEqual(value, this.__getDefault(key))) {
                // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                delete real[key]
            } else {
                onAttach?.()
                real[key] = value
            }
        }

        this.__cleanup = () => { // eslint-disable-line @typescript-eslint/unbound-method
            // Trigger removal of default values
            for (const key in defaults) {
                if (isStructuralMember(defaults[key])) {
                    (this as any)[key].__cleanup()
                    const child = real[key]
                    if (child && Object.keys(child).length === 0) {
                        // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
                        delete real[key]
                    }
                } else if (real[key] !== undefined) {
                    this.__setValue(key, real[key])
                }
            }
        }
    }

    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types, @typescript-eslint/no-empty-function
    __getValue (_key: keyof T): any { }
    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types, @typescript-eslint/no-empty-function
    __setValue (_key: keyof T, _value: any) { }
    // eslint-disable-next-line @typescript-eslint/no-empty-function
    __setDefaults (_defaults: T): void { }
    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types, @typescript-eslint/no-empty-function
    __getDefault (_key: keyof T): any { }
    // eslint-disable-next-line @typescript-eslint/explicit-module-boundary-types, @typescript-eslint/no-empty-function
    __cleanup () { }
}
