-- JetBrains' kotlin-lsp. fwcd/kotlin-language-server is deprecated.
-- Official Neovim setup disables single-file mode; the server expects a project root.
---@type vim.lsp.Config
return {
  single_file_support = false,
}
