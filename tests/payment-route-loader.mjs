import { resolve as resolvePath } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const projectRoot = fileURLToPath(new URL("../", import.meta.url));

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "next/server") {
    return {
      shortCircuit: true,
      url: pathToFileURL(resolvePath(projectRoot, "node_modules", "next", "server.js")).href,
    };
  }

  if (specifier.startsWith("@/")) {
    const sourcePath = resolvePath(projectRoot, "src", `${specifier.slice(2)}.ts`);
    return { shortCircuit: true, url: pathToFileURL(sourcePath).href };
  }

  return nextResolve(specifier, context);
}
