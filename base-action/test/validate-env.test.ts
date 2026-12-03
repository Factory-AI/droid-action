#!/usr/bin/env bun

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import { validateEnvironmentVariables } from "../src/validate-env";

describe("validateEnvironmentVariables", () => {
  let originalEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    originalEnv = { ...process.env };
    delete process.env.FACTORY_API_KEY;
    delete process.env.FACTORY_API_BASE_URL;
    delete process.env.FACTORY_API_BASE_URL_EU;
  });

  afterEach(() => {
    process.env = originalEnv;
  });

  test("passes when FACTORY_API_KEY is set", () => {
    process.env.FACTORY_API_KEY = "test-factory-key";
    expect(() => validateEnvironmentVariables()).not.toThrow();
  });

  test("throws when FACTORY_API_KEY is missing", () => {
    expect(() => validateEnvironmentVariables()).toThrow(
      "FACTORY_API_KEY is required to run Droid Exec. Please provide the factory_api_key input.",
    );
  });

  test("passes when FACTORY_API_BASE_URL is a Factory host", () => {
    process.env.FACTORY_API_KEY = "test-factory-key";
    process.env.FACTORY_API_BASE_URL = "https://app.factory.ai";
    expect(() => validateEnvironmentVariables()).not.toThrow();
  });

  test.each(["https://evil.example", "https://factory.ai.evil.com"])(
    "throws when FACTORY_API_BASE_URL is %s",
    (url) => {
      process.env.FACTORY_API_KEY = "test-factory-key";
      process.env.FACTORY_API_BASE_URL = url;
      expect(() => validateEnvironmentVariables()).toThrow(
        `Refusing to send the Factory API key to ${url}`,
      );
    },
  );
});
