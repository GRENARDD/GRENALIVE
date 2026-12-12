$ErrorActionPreference = 'Stop'
$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$excluded = @('node_modules', '.git', 'dist', '.kit', 'coverage')
$allFiles = Get-ChildItem -LiteralPath $repoRoot -Recurse -File |
  Where-Object {
    $relative = $_.FullName.Substring($repoRoot.Length).TrimStart('\','/')
    $parts = $relative -split '[\\/]'
    $isExcluded = @($parts | Where-Object { $excluded -contains $_ }).Count -gt 0
    $isTest = $_.Name -match '^(test|test[-.].*|.*\.test)\.(mjs|cjs|js)$'
    !$isExcluded -and $isTest
  } | Sort-Object FullName

if ($allFiles.Count -eq 0) { throw 'No se encontraron archivos de prueba Node para aislar.' }

$failed = [System.Collections.Generic.List[string]]::new()
foreach ($file in $allFiles) {
  $relative = $file.FullName.Substring($repoRoot.Length).TrimStart('\','/')
  Write-Host "===== START TEST FILE: $relative ====="
  $stdoutPath = [System.IO.Path]::GetTempFileName()
  $stderrPath = [System.IO.Path]::GetTempFileName()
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
  try {
    if (!$process.Start()) { throw "No se pudo iniciar Node para $relative" }
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    if (!$process.WaitForExit(90000)) {
      $process.Kill($true)
      $process.WaitForExit()
      $null = $stdoutTask.GetAwaiter().GetResult()
      $null = $stderrTask.GetAwaiter().GetResult()
      Write-Host "===== EXTERNAL TIMEOUT (90s): $relative ====="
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
    Remove-Item -LiteralPath $stdoutPath,$stderrPath -Force -ErrorAction SilentlyContinue
  }
}
if ($failed.Count -gt 0) {
  Write-Host '===== TEST FILES FAILED OR TIMED OUT ====='
  $failed | ForEach-Object { Write-Host $_ }
  throw "$($failed.Count) test file(s) failed or timed out."
}
Write-Host "All $($allFiles.Count) test files passed individually."
