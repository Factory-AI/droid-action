import type { DroidErrorCode } from "./utils/error-codes";

export class MissingApiKeyError extends Error {
  readonly errorCode: DroidErrorCode = "auth_error";

  constructor() {
    super(
      "FACTORY_API_KEY is required to run Droid Exec. Please provide the factory_api_key input.",
    );
    this.name = "MissingApiKeyError";
  }
}

export function validateEnvironmentVariables() {
  const factoryApiKey = process.env.FACTORY_API_KEY;

  if (!factoryApiKey || factoryApiKey.trim() === "") {
    throw new MissingApiKeyError();
  }
}
