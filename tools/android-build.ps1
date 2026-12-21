param(
  [string]$SdkPath = "$env:LOCALAPPDATA/Android/Sdk",
  [string]$JdkPath = 'C:/Program Files/Android/Android Studio/jbr',
  [string]$Platform = 'android-35',
  [string]$BuildTools = '35.0.0'
)
$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path $PSScriptRoot -Parent
$sourceRoot = Join-Path $projectRoot 'mobile/android'
$buildRoot = Join-Path $sourceRoot ('build/' + [Guid]::NewGuid().ToString('N'))
$classesPath = Join-Path $buildRoot 'classes'
$dexPath = Join-Path $buildRoot 'dex'
$sdkTools = Join-Path $SdkPath "build-tools/$BuildTools"
$androidJar = Join-Path $SdkPath "platforms/$Platform/android.jar"
$javaExe = Join-Path $JdkPath 'bin/java.exe'
$javacExe = Join-Path $JdkPath 'bin/javac.exe'
$jarExe = Join-Path $JdkPath 'bin/jar.exe'
$keytoolExe = Join-Path $JdkPath 'bin/keytool.exe'
foreach ($required in @($javaExe,$javacExe,$jarExe,$keytoolExe,$androidJar,(Join-Path $sdkTools 'aapt2.exe'),(Join-Path $sdkTools 'zipalign.exe'),(Join-Path $sdkTools 'lib/d8.jar'),(Join-Path $sdkTools 'lib/apksigner.jar'))) {
  if (!(Test-Path -LiteralPath $required -PathType Leaf)) { throw "Offline build prerequisite missing: $required" }
}
New-Item -ItemType Directory -Path $classesPath,$dexPath -Force | Out-Null
function Assert-Exit([string]$operation) { if ($LASTEXITCODE -ne 0) { throw "$operation failed with exit code $LASTEXITCODE" } }
$javaSources = @(Get-ChildItem -LiteralPath (Join-Path $sourceRoot 'src') -Recurse -Filter '*.java' | ForEach-Object FullName)
& $javacExe -encoding UTF-8 -source 8 -target 8 -classpath $androidJar -d $classesPath @javaSources
Assert-Exit 'javac Android sources'
& $javacExe -encoding UTF-8 -source 8 -target 8 -classpath $classesPath -d $classesPath (Join-Path $sourceRoot 'tests/OriginPolicyTest.java')
Assert-Exit 'javac origin tests'
& $javaExe -cp $classesPath OriginPolicyTest
Assert-Exit 'origin policy test'
$classFiles = @(Get-ChildItem -LiteralPath (Join-Path $classesPath 'com') -Recurse -Filter '*.class' | ForEach-Object FullName)
& $javaExe -cp (Join-Path $sdkTools 'lib/d8.jar') com.android.tools.r8.D8 --min-api 26 --lib $androidJar --output $dexPath @classFiles
Assert-Exit 'D8'
$unsignedPath=Join-Path $buildRoot 'unsigned.apk'
$alignedPath=Join-Path $buildRoot 'aligned.apk'
$apkPath=Join-Path $buildRoot 'mh-companion-debug.apk'
$resourcePath=Join-Path $buildRoot 'resources.zip'
$resourceFiles = @(Get-ChildItem -LiteralPath (Join-Path $sourceRoot 'res') -Recurse -File | ForEach-Object FullName)
& (Join-Path $sdkTools 'aapt2.exe') compile @resourceFiles -o $resourcePath
Assert-Exit 'aapt2 resource compile'
& (Join-Path $sdkTools 'aapt2.exe') link -I $androidJar --manifest (Join-Path $sourceRoot 'AndroidManifest.xml') -o $unsignedPath $resourcePath
Assert-Exit 'aapt2'
& $jarExe uf $unsignedPath -C $dexPath classes.dex
Assert-Exit 'APK dex package'
& (Join-Path $sdkTools 'zipalign.exe') -f 4 $unsignedPath $alignedPath
Assert-Exit 'zipalign'
# Disposable debug-only key; not a production signing identity. Never distributed as release signing.
$keyPath=Join-Path $buildRoot 'debug.keystore'
& $keytoolExe -genkeypair -keystore $keyPath -storepass android -keypass android -alias androiddebugkey -keyalg RSA -keysize 2048 -validity 30 -dname 'CN=Huixin Local Debug,O=Huixin,C=CN' -noprompt
Assert-Exit 'debug key generation'
& $javaExe -jar (Join-Path $sdkTools 'lib/apksigner.jar') sign --ks $keyPath --ks-key-alias androiddebugkey --ks-pass pass:android --key-pass pass:android --out $apkPath $alignedPath
Assert-Exit 'APK signing'
& $javaExe -jar (Join-Path $sdkTools 'lib/apksigner.jar') verify --verbose $apkPath
Assert-Exit 'APK signature verification'
& (Join-Path $sdkTools 'aapt2.exe') dump badging $apkPath
Assert-Exit 'APK manifest validation'
$sourceFiles = $javaSources + (Join-Path $sourceRoot 'AndroidManifest.xml') + @(Get-ChildItem -LiteralPath (Join-Path $sourceRoot 'res') -Recurse -File | ForEach-Object FullName)
$sourceHashes = @($sourceFiles | ForEach-Object { @{path=$_.Substring($projectRoot.Length+1).Replace('\','/');sha256=(Get-FileHash -Algorithm SHA256 -LiteralPath $_).Hash} })
$receipt = @{builtAt=[DateTime]::UtcNow.ToString('o');apk=$apkPath;sha256=(Get-FileHash -Algorithm SHA256 -LiteralPath $apkPath).Hash;platform=$Platform;buildTools=$BuildTools;signatureVerified=$true;installedOnDevice=$false;signing='ephemeral local debug only';sourceHashes=$sourceHashes}
$receipt | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $buildRoot 'result.json') -Encoding utf8
Write-Output "APK: $apkPath"
Write-Output "Receipt: $(Join-Path $buildRoot 'result.json')"
