$process = $null

try {
  $startInfo = [Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = (Get-Command node.exe -ErrorAction Stop).Source
  $startInfo.Arguments = "--env-file-if-exists=.env scripts/reservation-capacity-concurrency-e2e.js"
  $startInfo.WorkingDirectory = Split-Path $PSScriptRoot -Parent
  $startInfo.UseShellExecute = $false
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true

  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  [void]$process.Start()
  $outputTask = $process.StandardOutput.ReadToEndAsync()
  $errorTask = $process.StandardError.ReadToEndAsync()

  $process.WaitForExit()
  $output = $outputTask.GetAwaiter().GetResult()
  [void]$errorTask.GetAwaiter().GetResult()

  if ($output) {
    Write-Output $output.TrimEnd()
  } elseif ($process.ExitCode -ne 0) {
    Write-Output "Integration harness: FAIL"
  }
  exit $process.ExitCode
} catch {
  Write-Output "Integration harness: FAIL"
  exit 1
} finally {
  if ($process) {
    $process.Dispose()
  }
}
