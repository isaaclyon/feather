// Test plugin: the real Anthropic provider, pointed at the fake API.
export default (ctx) => {
	const real = ctx.models.getProvider("anthropic");
	const models = () => real.getModels().map((model) => ({ ...model, baseUrl: "http://fakes:8080" }));
	ctx.models.setProvider({ ...real, getModels: models });
	return { name: "fake-model" };
};
