// Who signs the Windows installer, and what GitHub has to hold for that. The rule sign-windows.yml
// and desktop-release.yml follow; see docs/release-signing.md.

export type Signer = "azure" | "signpath";

const VARIABLES: Record<Signer, string[]> = {
	azure: [
		"AZURE_CLIENT_ID",
		"AZURE_TENANT_ID",
		"AZURE_SIGNING_ENDPOINT",
		"AZURE_SIGNING_ACCOUNT",
		"AZURE_CERTIFICATE_PROFILE",
	],
	signpath: ["SIGNPATH_ORGANIZATION_ID", "SIGNPATH_PROJECT_SLUG", "SIGNPATH_SIGNING_POLICY_SLUG"],
};

const TOKEN = "SIGNPATH_API_TOKEN";
const TOKEN_ENVIRONMENT = "signpath-signing";

/** The signer the WINDOWS_SIGNER variable picks: Azure unless it says otherwise. */
export function windowsSigner(variable: string): Signer {
	const signer = variable.trim() || "azure";
	if (signer !== "azure" && signer !== "signpath")
		throw new Error(`WINDOWS_SIGNER is "${signer}"; it must be azure or signpath`);
	return signer;
}

/** Names only: the values are not ours to read. */
export interface OnGitHub {
	variables: Set<string>;
	/** The repository's secrets, or an environment's. */
	secrets(environment?: string): Set<string>;
}

/** What `signer` still needs before it can sign, in words. */
export function missingToSignWindows(signer: Signer, on: OnGitHub): string[] {
	const missing = VARIABLES[signer].filter((name) => !on.variables.has(name));
	if (signer === "signpath") {
		if (!on.secrets(TOKEN_ENVIRONMENT).has(TOKEN))
			missing.push(`${TOKEN} in the ${TOKEN_ENVIRONMENT} environment`);
		if (on.secrets().has(TOKEN))
			missing.push(`${TOKEN} is still a repository secret, which every workflow can read`);
	}
	return missing;
}
