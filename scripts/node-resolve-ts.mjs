// Orca は拡張子なしの相対 import（'./protocol'）を .ts に解決する。素の Node でも同じように解決する
import { registerHooks } from 'node:module'

registerHooks({
  resolve(specifier, context, next) {
    try {
      return next(specifier, context)
    } catch (error) {
      if (specifier.startsWith('.') && !/\.[cm]?[jt]sx?$/.test(specifier)) {
        return next(`${specifier}.ts`, context)
      }
      throw error
    }
  }
})
