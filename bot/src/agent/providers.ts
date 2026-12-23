import type { Provider } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { withAnthropicOAuthShaping } from "../../vendor/anthropic-oauth-transport.js";

/**
 * The pi-ai provider for an id. Anthropic is loaded directly and wrapped by @gotgenes/pi-anthropic-auth, which shapes
 * requests only when the credential is a Claude subscription login (API keys pass through untouched). Every caller
 * (main model, fallbacks, helpers, login) loads providers here, so all of them are covered. Any other built-in
 * provider comes from the full catalog, which is loaded only when needed.
 */
export async function loadProvider(id: string): Promise<Provider | undefined> {
	if (id === "anthropic") return withAnthropicOAuthShaping(anthropicProvider()) as unknown as Provider;
	const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
	return builtinProviders().find((provider) => provider.id === id);
}
