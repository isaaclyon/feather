import type { AuthInteraction, MutableModels } from "@earendil-works/pi-ai";
import { chooseOption, describe } from "../auth/interaction.ts";
import { errorSummary } from "../runtime/log.ts";

export type LoginStep = { url?: string; text: string };
type Attempt = { cancel: AbortController; answer?: (code: string) => void; done: Promise<string | undefined> };

/** Sign in to the model provider from the app: it shows a link, and takes the code the provider's page gives. */
export class ModelLogin {
	readonly #models: MutableModels;
	readonly #provider: string;
	#attempt: Attempt | undefined;

	constructor(models: MutableModels, provider: string) {
		this.#models = models;
		this.#provider = provider;
	}

	async signedIn(): Promise<boolean> {
		return (await this.#models.checkAuth(this.#provider)) !== undefined;
	}

	/** Start over, and return the link once the provider waits for the code. */
	start(): Promise<LoginStep> {
		this.#attempt?.cancel.abort();
		const cancel = new AbortController();
		return new Promise((resolve, reject) => {
			const step: LoginStep = { text: "" };
			const attempt: Attempt = { cancel, done: Promise.resolve(undefined) };
			const interaction: AuthInteraction = {
				signal: cancel.signal,
				notify: (event) => {
					if (event.type === "auth_url") step.url = event.url;
					else step.text = describe(event).trim();
				},
				prompt: async (prompt) => {
					if (prompt.type === "select") return chooseOption(prompt.options);
					return new Promise<string>((answer, stop) => {
						attempt.answer = answer;
						cancel.signal.addEventListener("abort", () => stop(new Error("Sign-in cancelled")), { once: true });
						resolve({ ...step, text: step.text || prompt.message });
					});
				},
			};
			const type = this.#models.getProvider(this.#provider)?.auth.oauth === undefined ? "api_key" : "oauth";
			attempt.done = this.#models.login(this.#provider, type, interaction).then(
				() => undefined,
				(error: unknown) => errorSummary(error),
			);
			this.#attempt = attempt;
			void attempt.done.then((problem) => {
				if (problem !== undefined) reject(new Error(problem));
			});
		});
	}

	/** The code from the provider's page. Returns what went wrong, if anything did. */
	async finish(code: string): Promise<string | undefined> {
		const attempt = this.#attempt;
		if (attempt?.answer === undefined) return "Start the sign-in again.";
		this.#attempt = undefined;
		attempt.answer(code);
		return attempt.done;
	}
}
