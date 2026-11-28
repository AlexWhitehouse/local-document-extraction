class AssistantContractError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssistantContractError";
  }
}

export function failAssistantContract(message: string): never {
  throw new AssistantContractError(message);
}
