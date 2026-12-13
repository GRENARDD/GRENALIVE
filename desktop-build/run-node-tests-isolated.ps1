param([string]$RepoRoot = (Join-Path $PSScriptRoot '..'))
$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path $RepoRoot).Path
$excluded = @('node_modules', '.git', 'dist', '.kit', 'coverage')
$testPattern = '^(?:test(?:[-.].*)?|.*\.test)\.(mjs|cjs|js)$'

function Get-NodeTestFiles([string]$Directory) {
  foreach ($item in Get-ChildItem -LiteralPath $Directory -Force) {
    if ($item.PSIsContainer) {
      if ($excluded -notcontains $item.Name) {
        Get-NodeTestFiles $item.FullName
      }
    } elseif ($item.Name -match $testPattern) {
      $item
    }
  }
}

$allFiles = @(Get-NodeTestFiles $repoRoot | Sort-Object FullName)
if ($allFiles.Count -eq 0) { throw 'No se encontraron archivos de prueba Node para aislar.' }

$failed = [System.Collections.Generic.List[string]]::new()
foreach ($file in $allFiles) {
  $relative = $file.FullName.Substring($repoRoot.Length).TrimStart([char[]]@(92,47))
  Write-Host "===== START TEST FILE: $relative ====="
  $psi = [System.Diagnostics.ProcessStartInfo]::new()
  $psi.FileName = (Get-Command node -ErrorAction Stop).Source
  $psi.WorkingDirectory = $repoRoot
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  foreach ($arg in @('--test', '--test-timeout=60000', '--test-reporter=spec', $file.FullName)) {
    [void]$psi.ArgumentList.Add($arg)
  }
  $process = [System.Diagnostics.Process]::new()
  $process.StartInfo = $psi
  # The Chromium pixel-render test is substantially heavier when isolated; keep it enabled with a larger external cap.
  $externalTimeoutMs = if ($file.Name -eq 'obs-mascot-alpha-pixels.test.mjs') { 180000 } else { 90000 }
  try {
    if (!$process.Start()) { throw "No se pudo iniciar Node para $relative" }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (!$process.WaitForExit($externalTimeoutMs)) {
      $process.Kill($true)
      $process.WaitForExit()
      $stdout = $stdoutTask.GetAwaiter().GetResult()
      $stderr = $stderrTask.GetAwaiter().GetResult()
      if ($stdout) { Write-Host $stdout }
      if ($stderr) { Write-Host $stderr }
      Write-Host "===== EXTERNAL TIMEOUT ($externalTimeoutMs ms): $relative ====="
      $failed.Add("$relative [external timeout 90s]")
    } else {
      $stdout = $stdoutTask.GetAwaiter().GetResult()
      $stderr = $stderrTask.GetAwaiter().GetResult()
      if ($stdout) { Write-Host $stdout }
      if ($stderr) { Write-Host $stderr }
      if ($process.ExitCode -ne 0) {
        Write-Host "===== FAILED (exit $($process.ExitCode)): $relative ====="
        $failed.Add("$relative [exit $($process.ExitCode)]")
      } else {
        Write-Host "===== PASSED: $relative ====="
      }
    }
  } finally {
    $process.Dispose()
  }
}
if ($failed.Count -gt 0) {
  Write-Host '===== TEST FILES FAILED OR TIMED OUT ====='
  $failed | ForEach-Object { Write-Host $_ }
  throw "$($failed.Count) test file(s) failed or timed out."
}
Write-Host "All $($allFiles.Count) test files passed individually."
