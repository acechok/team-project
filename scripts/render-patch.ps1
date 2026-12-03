# =====================================================================
# render-patch.ps1 - render patch.template.yml into runtime\patch.yml
# Called by start.cmd. Do not run manually unless debugging.
# =====================================================================
param(
  [Parameter(Mandatory = $true)][string]$Root,
  [Parameter(Mandatory = $true)][string]$Template,
  [Parameter(Mandatory = $true)][string]$Out,
  [Parameter(Mandatory = $true)][string]$LlmApiUrl,
  [Parameter(Mandatory = $true)][AllowEmptyString()][string]$LlmApiKey,
  [Parameter(Mandatory = $true)][string]$LlmModel,
  [Parameter(Mandatory = $true)][string]$LlmChatBaseUrl,
  [Parameter(Mandatory = $false)][string]$LlmChatContextLength = '',
  [Parameter(Mandatory = $false)][string]$LlmChatMaxTokens = ''
)

$ErrorActionPreference = 'Stop'

function Escape-YamlSingleQuoted([string]$value) {
  # YAML single-quoted style: a literal single quote is doubled.
  return $value.Replace("'", "''")
}

$root = $Root.TrimEnd('\') + '\'
$replacements = [ordered]@{
  '@@ROOT@@'            = $root
  '@@LLM_API_URL@@'     = Escape-YamlSingleQuoted $LlmApiUrl
  '@@LLM_API_KEY@@'     = Escape-YamlSingleQuoted $LlmApiKey
  '@@LLM_MODEL@@'       = Escape-YamlSingleQuoted $LlmModel
  '@@LLM_CHAT_BASE_URL@@' = Escape-YamlSingleQuoted $LlmChatBaseUrl
  '@@LLM_CHAT_CONTEXT_LENGTH@@' = Escape-YamlSingleQuoted $LlmChatContextLength
  '@@LLM_CHAT_MAX_TOKENS@@' = Escape-YamlSingleQuoted $LlmChatMaxTokens
}

$content = Get-Content -LiteralPath $Template -Raw -Encoding UTF8
foreach ($key in $replacements.Keys) {
  $content = $content.Replace($key, [string]$replacements[$key])
}

$remaining = [regex]::Matches($content, '@@[A-Z_]+@@')
if ($remaining.Count -gt 0) {
  throw "render-patch: unresolved placeholders: $(($remaining | ForEach-Object Value | Select-Object -Unique) -join ', ')"
}

$outDir = Split-Path -Parent $Out
if (-not (Test-Path -LiteralPath $outDir)) {
  New-Item -ItemType Directory -Path $outDir -Force | Out-Null
}
# UTF8 without BOM (PS 5.1 compatible).
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText($Out, $content, $utf8NoBom)
Write-Host "patch rendered: $Out"
