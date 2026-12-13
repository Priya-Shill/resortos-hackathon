$securePassword = $null
$password = $null
$passwordBuffer = [IntPtr]::Zero
$process = $null

try {
  $securePassword = Read-Host "Demo guest password" -AsSecureString
  $passwordBuffer = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($securePassword)
  $password = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($passwordBuffer)

  $startInfo = [Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = (Get-Command node.exe -ErrorAction Stop).Source
  $startInfo.Arguments = "--env-file-if-exists=.env scripts/live-redemption-e2e-harness.js"
  $startInfo.WorkingDirectory = Split-Path $PSScriptRoot -Parent
  $startInfo.UseShellExecute = $false
  $startInfo.RedirectStandardInput = $true
  $startInfo.RedirectStandardOutput = $true
  $startInfo.RedirectStandardError = $true

  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  [void]$process.Start()
  $outputTask = $process.StandardOutput.ReadToEndAsync()
  $errorTask = $process.StandardError.ReadToEndAsync()

  $inputBytes = [Text.Encoding]::UTF8.GetBytes($password + "`n")
  $process.StandardInput.BaseStream.Write($inputBytes, 0, $inputBytes.Length)
  $process.StandardInput.BaseStream.Flush()
  $process.StandardInput.Close()
  $password = $null
  [Array]::Clear($inputBytes, 0, $inputBytes.Length)

  $process.WaitForExit()
  $output = $outputTask.GetAwaiter().GetResult()
  [void]$errorTask.GetAwaiter().GetResult()

  if ($output) {
    Write-Output $output.TrimEnd()
  } elseif ($process.ExitCode -ne 0) {
    Write-Output "Harness execution: FAIL"
  }
  exit $process.ExitCode
} catch {
  Write-Output "Harness execution: FAIL"
  exit 1
} finally {
  $password = $null
  if ($passwordBuffer -ne [IntPtr]::Zero) {
    [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($passwordBuffer)
  }
  if ($securePassword) {
    $securePassword.Dispose()
  }
  if ($process) {
    $process.Dispose()
  }
}
