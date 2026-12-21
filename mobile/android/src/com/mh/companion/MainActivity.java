package com.mh.companion;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.graphics.Color;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.PermissionRequest;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;
import java.io.ByteArrayInputStream;

/** Native Android host; never exposes a JavaScript bridge or loads bundled file:// content. */
public final class MainActivity extends Activity {
    private WebView web;
    private LinearLayout root;
    private TextView notice;
    private ProgressBar progress;
    private String origin = "";
    private boolean failed = false;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        getWindow().setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE);
        root = new LinearLayout(this);root.setOrientation(LinearLayout.VERTICAL);root.setBackgroundColor(Color.rgb(245,245,242));
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(), insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());return insets;
        });
        setContentView(root);
        String saved = getPreferences(MODE_PRIVATE).getString("serverOrigin", "");
        if (!saved.isEmpty()) { try { origin=OriginPolicy.normalize(saved); showWeb(); } catch(IllegalArgumentException e) { showSettings(); } }
        else showSettings();
    }
    private int dp(int value) { return (int)(value*getResources().getDisplayMetrics().density+.5f); }
    private TextView text(String value, int size) { TextView t=new TextView(this);t.setText(value);t.setTextSize(size);t.setTextColor(Color.rgb(20,20,19));t.setPadding(dp(20),dp(14),dp(20),dp(14));return t; }
    private void clearWeb() { if(web!=null){web.stopLoading();web.loadUrl("about:blank");web.removeAllViews();web.destroy();web=null;}root.removeAllViews(); }
    private void showSettings() {
        clearWeb();
        root.addView(text("彗心随行",28));root.addView(text("连接你的远控服务器",21));
        root.addView(text("填写已部署的 HTTPS 服务器地址。电脑主动连接服务器后，你可以跨网络查看任务并发送指令。",15));
        EditText address=new EditText(this);address.setSingleLine(true);address.setInputType(android.text.InputType.TYPE_CLASS_TEXT|android.text.InputType.TYPE_TEXT_VARIATION_URI);address.setHint("https://relay.example.com");address.setText(origin);address.setPadding(dp(20),dp(14),dp(20),dp(14));root.addView(address);
        TextView error=text("",14);root.addView(error);
        Button connect=new Button(this);connect.setText("保存地址并连接");root.addView(connect);
        connect.setOnClickListener(view->{try{
            final String next=OriginPolicy.normalize(address.getText().toString());
            connect.setEnabled(false);
            CookieManager.getInstance().removeAllCookies(value->{
                origin=next;getPreferences(MODE_PRIVATE).edit().putString("serverOrigin",origin).apply();showWeb();
            });
        }catch(IllegalArgumentException ex){error.setText("请输入完整 HTTPS 地址，不含用户名、路径、查询参数或片段。");}});
        root.addView(text("本机仅保存服务器地址。访问令牌在网页内登录，不记录到原生设置。更换服务器会清除旧登录。",13));
    }
    private void showWeb() {
        clearWeb();failed=false;
        LinearLayout bar=new LinearLayout(this);bar.setOrientation(LinearLayout.HORIZONTAL);
        TextView title=text("彗心随行",17);bar.addView(title,new LinearLayout.LayoutParams(0,dp(52),1));
        Button retry=new Button(this);retry.setText("重连");retry.setContentDescription("重新连接服务器");bar.addView(retry);
        Button settings=new Button(this);settings.setText("服务器");bar.addView(settings);root.addView(bar);
        progress=new ProgressBar(this,null,android.R.attr.progressBarStyleHorizontal);root.addView(progress,new LinearLayout.LayoutParams(-1,dp(3)));
        notice=text("",13);notice.setVisibility(View.GONE);root.addView(notice);
        web=new WebView(this);WebView.setWebContentsDebuggingEnabled(false);
        WebSettings config=web.getSettings();config.setJavaScriptEnabled(true);config.setDomStorageEnabled(false);config.setDatabaseEnabled(false);
        config.setAllowFileAccess(false);config.setAllowContentAccess(false);config.setAllowFileAccessFromFileURLs(false);config.setAllowUniversalAccessFromFileURLs(false);
        config.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);config.setCacheMode(WebSettings.LOAD_NO_CACHE);config.setSaveFormData(false);
        config.setSupportMultipleWindows(false);config.setJavaScriptCanOpenWindowsAutomatically(false);config.setMediaPlaybackRequiresUserGesture(true);config.setSafeBrowsingEnabled(true);
        CookieManager.getInstance().setAcceptCookie(true);CookieManager.getInstance().setAcceptThirdPartyCookies(web,false);
        web.setWebChromeClient(new WebChromeClient(){
            @Override public void onProgressChanged(WebView view,int value){progress.setProgress(value);progress.setVisibility(value==100?View.GONE:View.VISIBLE);}
            @Override public void onPermissionRequest(PermissionRequest request){request.deny();}
            @Override public void onGeolocationPermissionsShowPrompt(String host,android.webkit.GeolocationPermissions.Callback cb){cb.invoke(host,false,false);}
        });
        web.setWebViewClient(new WebViewClient(){
            @Override public boolean shouldOverrideUrlLoading(WebView view,WebResourceRequest request){
                String url=request.getUrl().toString();if(OriginPolicy.permits(origin,url))return false;
                if(request.isForMainFrame() && request.hasGesture())openExternal(request.getUrl());return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view,WebResourceRequest request){
                if(OriginPolicy.permits(origin,request.getUrl().toString()))return null;
                return new WebResourceResponse("text/plain","UTF-8",403,"Blocked",null,new ByteArrayInputStream(new byte[0]));
            }
            @Override public void onReceivedSslError(WebView view,SslErrorHandler handler,SslError error){handler.cancel();showFailure("服务器证书无法验证。请修复 HTTPS 配置后重连。");}
            @Override public void onReceivedError(WebView view,WebResourceRequest request,WebResourceError error){if(request.isForMainFrame())showFailure("暂时无法连接服务器。请检查网络或服务器地址，然后点“重连”。");}
            @Override public void onReceivedHttpError(WebView view,WebResourceRequest request,WebResourceResponse response){if(request.isForMainFrame())showFailure("服务器暂不可用（"+response.getStatusCode()+"）。请稍后重连。");}
            @Override public void onPageStarted(WebView view,String url,android.graphics.Bitmap icon){failed=false;notice.setVisibility(View.GONE);}
            @Override public void onPageFinished(WebView view,String url){if(!failed)notice.setVisibility(View.GONE);}
        });
        root.addView(web,new LinearLayout.LayoutParams(-1,0,1));
        retry.setOnClickListener(view->{if(web!=null)web.loadUrl(origin+"/mobile/");});
        settings.setOnClickListener(view->new AlertDialog.Builder(this).setTitle("更换服务器").setMessage("离开当前工作台并修改连接地址？未发送的内容不会保留。").setNegativeButton("继续工作",null).setPositiveButton("设置",(dialog,which)->showSettings()).show());
        web.loadUrl(origin+"/mobile/");
    }
    private void showFailure(String message){failed=true;notice.setText(message);notice.setVisibility(View.VISIBLE);progress.setVisibility(View.GONE);}
    private void openExternal(Uri uri){if(!"https".equalsIgnoreCase(uri.getScheme()))return;try{startActivity(new Intent(Intent.ACTION_VIEW,uri));}catch(android.content.ActivityNotFoundException e){showFailure("没有可用的浏览器打开外部链接。");}}
    @Override public void onBackPressed(){if(web!=null && web.canGoBack())web.goBack();else super.onBackPressed();}
    @Override protected void onPause(){if(web!=null)web.onPause();super.onPause();}
    @Override protected void onResume(){super.onResume();if(web!=null)web.onResume();}
    @Override protected void onDestroy(){clearWeb();super.onDestroy();}
}
