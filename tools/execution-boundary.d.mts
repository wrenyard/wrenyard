import type ts from 'typescript'

export declare const EXECUTION_PREFIX: string
export declare const EXECUTION_DRIVERS_PREFIX: string
export declare const EXECUTION_PI_DRIVER_PREFIX: string
export declare const EXECUTION_ACP_DRIVER_PREFIX: string
export declare const EXECUTION_PUBLIC_ENTRIES: ReadonlySet<string>
export declare const BUSINESS_ROLES: ReadonlySet<string>
export declare const FORBIDDEN_ROLE_SYMBOLS: ReadonlySet<string>

export declare function executionBoundaryErrors(
  sourceFiles: ReadonlyMap<string, ts.SourceFile>,
  resolveImport?: (fromRel: string, spec: string) => string | null | undefined,
): string[]
