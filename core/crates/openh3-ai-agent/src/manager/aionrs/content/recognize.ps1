# Offline dictation. Input is raw 16 kHz mono PCM on stdin, never a path or command.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$audio = [System.IO.MemoryStream]::new()
$engine = $null
try {
    [Console]::OpenStandardInput().CopyTo($audio)
    $audio.Position = 0
    Add-Type -AssemblyName System.Speech
    $available = [System.Speech.Recognition.SpeechRecognitionEngine]::InstalledRecognizers()
    $recognizer = $available | Where-Object { $_.Culture.Name -eq [System.Globalization.CultureInfo]::CurrentUICulture.Name } | Select-Object -First 1
    if (!$recognizer) { $recognizer = $available | Select-Object -First 1 }
    if (!$recognizer) { exit 2 }
    $engine = [System.Speech.Recognition.SpeechRecognitionEngine]::new($recognizer)
    $engine.LoadGrammar([System.Speech.Recognition.DictationGrammar]::new())
    $format = [System.Speech.AudioFormat.SpeechAudioFormatInfo]::new(16000,
        [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)
    $engine.SetInputToAudioStream($audio, $format)
    $segments = @()
    do {
        try { $item = $engine.Recognize() }
        catch [System.InvalidOperationException] { break }
        if ($null -ne $item -and $item.Text) {
            $segments += [PSCustomObject]@{
                confidence = [Math]::Round($item.Confidence, 2)
                text = $item.Text
            }
        }
    } while ($null -ne $item)
    [PSCustomObject]@{language = $recognizer.Culture.Name; segments = $segments} | ConvertTo-Json -Depth 4 -Compress
} finally {
    if ($engine) { $engine.Dispose() }
    $audio.Dispose()
}
