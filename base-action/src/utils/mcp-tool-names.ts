export function normalizeMcpToolList(tools: string): string {
  return tools
    .split(",")
    .map((tool) => {
      // Leave triple underscores inside an already qualified tool name alone.
      const separator = tool.indexOf("__");
      if (
        separator > 0 &&
        tool.startsWith("___", separator) &&
        tool[separator + 3] !== "_"
      ) {
        return tool.replace("___", "__");
      }
      return tool;
    })
    .join(",");
}
