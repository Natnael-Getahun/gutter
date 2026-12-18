package dev.gutter.reader;

import android.app.Activity;
import android.content.ContentValues;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.webkit.JavascriptInterface;
import android.webkit.MimeTypeMap;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.ByteArrayInputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.Map;

public class MainActivity extends Activity {
  private static final String HOST = "appassets.androidplatform.net";
  private static final String START_URL = "https://" + HOST + "/index.html";
  private static final int FILE_CHOOSER_REQUEST = 1001;
  private WebView webView;
  private ValueCallback<Uri[]> filePathCallback;

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    Window window = getWindow();
    window.setStatusBarColor(Color.parseColor("#f7f3ea"));
    window.setNavigationBarColor(Color.parseColor("#2f2a24"));
    int uiFlags = View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
    if (Build.VERSION.SDK_INT >= 26) {
      uiFlags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
    }
    window.getDecorView().setSystemUiVisibility(uiFlags);

    webView = new WebView(this);
    webView.setBackgroundColor(Color.parseColor("#f7f3ea"));
    setContentView(webView, new ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

    WebSettings settings = webView.getSettings();
    settings.setJavaScriptEnabled(true);
    settings.setDomStorageEnabled(true);
    settings.setDatabaseEnabled(true);
    settings.setAllowFileAccess(false);
    settings.setAllowContentAccess(true);
    settings.setMediaPlaybackRequiresUserGesture(false);
    settings.setJavaScriptCanOpenWindowsAutomatically(false);
    settings.setSupportMultipleWindows(false);
    settings.setLoadWithOverviewMode(false);
    settings.setUseWideViewPort(false);
    settings.setBuiltInZoomControls(false);
    settings.setDisplayZoomControls(false);
    settings.setTextZoom(100);

    webView.addJavascriptInterface(new GutterBridge(), "GutterAndroid");
    webView.setWebViewClient(new WebViewClient() {
      @Override
      public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        Uri uri = request.getUrl();
        if (uri != null && HOST.equals(uri.getHost())) {
          return serveAsset(uri);
        }
        return super.shouldInterceptRequest(view, request);
      }

      @Override
      public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        Uri uri = request.getUrl();
        if (uri != null && HOST.equals(uri.getHost())) return false;
        return true;
      }
    });
    webView.setWebChromeClient(new WebChromeClient() {
      @Override
      public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
        if (filePathCallback != null) filePathCallback.onReceiveValue(null);
        filePathCallback = callback;
        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        if (params != null && params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE) {
          intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        }
        try {
          startActivityForResult(Intent.createChooser(intent, "Choose a file"), FILE_CHOOSER_REQUEST);
        } catch (Exception e) {
          filePathCallback = null;
          return false;
        }
        return true;
      }
    });
    webView.loadUrl(START_URL);
  }

  @Override
  protected void onActivityResult(int requestCode, int resultCode, Intent data) {
    if (requestCode == FILE_CHOOSER_REQUEST) {
      Uri[] results = null;
      if (resultCode == RESULT_OK && data != null) {
        if (data.getClipData() != null) {
          int count = data.getClipData().getItemCount();
          results = new Uri[count];
          for (int i = 0; i < count; i++) results[i] = data.getClipData().getItemAt(i).getUri();
        } else if (data.getData() != null) {
          results = new Uri[] { data.getData() };
        }
      }
      if (filePathCallback != null) {
        filePathCallback.onReceiveValue(results);
        filePathCallback = null;
      }
      return;
    }
    super.onActivityResult(requestCode, resultCode, data);
  }

  @Override
  public void onBackPressed() {
    if (webView != null && webView.canGoBack()) {
      webView.goBack();
      return;
    }
    super.onBackPressed();
  }

  @Override
  protected void onDestroy() {
    if (webView != null) {
      webView.removeJavascriptInterface("GutterAndroid");
      webView.destroy();
      webView = null;
    }
    super.onDestroy();
  }

  private String mimeFor(String path) {
    int dot = path.lastIndexOf('.');
    String ext = dot >= 0 ? path.substring(dot + 1).toLowerCase() : "";
    switch (ext) {
      case "html": return "text/html";
      case "js":
      case "mjs": return "text/javascript";
      case "css": return "text/css";
      case "json": return "application/json";
      case "webmanifest": return "application/manifest+json";
      case "svg": return "image/svg+xml";
      case "png": return "image/png";
      case "jpg":
      case "jpeg": return "image/jpeg";
      case "webp": return "image/webp";
      case "ttf": return "font/ttf";
      case "woff2": return "font/woff2";
      case "txt": return "text/plain";
      default: {
        String guessed = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        return guessed == null ? "application/octet-stream" : guessed;
      }
    }
  }

  private WebResourceResponse serveAsset(Uri uri) {
    String path = uri.getPath();
    if (path == null || path.isEmpty() || "/".equals(path)) path = "/index.html";
    try {
      path = URLDecoder.decode(path, "UTF-8");
    } catch (Exception ignored) {
      /* keep the raw path */
    }
    if (path.contains("..")) return notFound();
    if (!path.startsWith("/")) path = "/" + path;
    String assetPath = "dist" + path;
    String mime = mimeFor(path);
    String charset = (mime.startsWith("text/") || mime.equals("application/json") || mime.equals("application/manifest+json") || mime.equals("image/svg+xml")) ? "utf-8" : null;
    Map<String, String> headers = new HashMap<>();
    headers.put("Cache-Control", "no-cache");
    headers.put("X-Content-Type-Options", "nosniff");
    try {
      InputStream stream = getAssets().open(assetPath);
      return new WebResourceResponse(mime, charset, 200, "OK", headers, stream);
    } catch (IOException e) {
      return notFound();
    }
  }

  private WebResourceResponse notFound() {
    Map<String, String> headers = new HashMap<>();
    headers.put("Cache-Control", "no-store");
    return new WebResourceResponse(
        "text/plain",
        "utf-8",
        404,
        "Not Found",
        headers,
        new ByteArrayInputStream(new byte[0]));
  }

  public class GutterBridge {
    @JavascriptInterface
    public void saveTextFile(String filename, String content) {
      if (filename == null || content == null) return;
      String cleaned = filename.replaceAll("[^A-Za-z0-9._-]", "_");
      if (cleaned.isEmpty()) cleaned = "gutter-backup.json";
      final String safe = cleaned;
      try {
        if (Build.VERSION.SDK_INT >= 29) {
          ContentValues values = new ContentValues();
          values.put(MediaStore.Downloads.DISPLAY_NAME, safe);
          values.put(MediaStore.Downloads.MIME_TYPE, "application/json");
          values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
          Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
          if (uri == null) throw new IOException("no download uri");
          OutputStream out = getContentResolver().openOutputStream(uri);
          if (out == null) throw new IOException("no download stream");
          out.write(content.getBytes(StandardCharsets.UTF_8));
          out.close();
        } else {
          File dir = getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
          if (dir == null) dir = getFilesDir();
          dir.mkdirs();
          File file = new File(dir, safe);
          FileOutputStream out = new FileOutputStream(file);
          out.write(content.getBytes(StandardCharsets.UTF_8));
          out.close();
        }
        runOnUiThread(new Runnable() {
          @Override
          public void run() {
            Toast.makeText(MainActivity.this, "Saved " + safe + " to Downloads", Toast.LENGTH_LONG).show();
          }
        });
      } catch (Exception e) {
        runOnUiThread(new Runnable() {
          @Override
          public void run() {
            Toast.makeText(MainActivity.this, "Could not save " + safe, Toast.LENGTH_LONG).show();
          }
        });
      }
    }
  }
}
