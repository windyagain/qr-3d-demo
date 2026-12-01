package demo.qr3d;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.hardware.Camera;
import android.os.Bundle;
import android.view.Gravity;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.widget.FrameLayout;
import android.widget.TextView;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.ReaderException;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;

import java.io.IOException;
import java.net.URI;
import java.util.List;

@SuppressWarnings("deprecation")
public class ScanActivity extends Activity implements SurfaceHolder.Callback {
    private static final int CAMERA_PERMISSION = 1;
    private Camera camera;
    private SurfaceHolder surface;
    private TextView message;
    private boolean resumed;
    private long lastDecode;

    @Override
    public void onCreate(Bundle state) {
        super.onCreate(state);
        FrameLayout frame = new FrameLayout(this);
        SurfaceView preview = new SurfaceView(this);
        frame.addView(preview);
        message = new TextView(this);
        message.setPadding(20, 20, 20, 20);
        message.setBackgroundColor(0xDDFFFFFF);
        message.setText("将电脑上的二维码放入画面");
        frame.addView(message, new FrameLayout.LayoutParams(-1, -2, Gravity.BOTTOM));
        setContentView(frame);
        preview.getHolder().addCallback(this);
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.CAMERA}, CAMERA_PERMISSION);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        resumed = true;
        startPreview();
    }

    @Override
    protected void onPause() {
        resumed = false;
        stopPreview();
        super.onPause();
    }

    @Override
    public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code == CAMERA_PERMISSION && results.length > 0
                && results[0] == PackageManager.PERMISSION_GRANTED) {
            startPreview();
        } else {
            message.setText("请在系统设置中允许相机权限，再重新打开扫码页。");
        }
    }

    @Override
    public void surfaceCreated(SurfaceHolder holder) {
        surface = holder;
        startPreview();
    }

    @Override
    public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {}

    @Override
    public void surfaceDestroyed(SurfaceHolder holder) {
        surface = null;
        stopPreview();
    }

    private void startPreview() {
        if (!resumed || surface == null || camera != null
                || checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            return;
        }
        try {
            camera = Camera.open();
            Camera.Parameters parameters = camera.getParameters();
            List<String> focusModes = parameters.getSupportedFocusModes();
            if (focusModes != null && focusModes.contains(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE)) {
                parameters.setFocusMode(Camera.Parameters.FOCUS_MODE_CONTINUOUS_PICTURE);
            }
            parameters.setPreviewFormat(android.graphics.ImageFormat.NV21);
            camera.setParameters(parameters);
            Camera.CameraInfo info = new Camera.CameraInfo();
            for (int index = 0; index < Camera.getNumberOfCameras(); index++) {
                Camera.getCameraInfo(index, info);
                if (info.facing == Camera.CameraInfo.CAMERA_FACING_BACK) break;
            }
            camera.setDisplayOrientation(info.orientation);
            camera.setPreviewDisplay(surface);
            Camera.Size size = camera.getParameters().getPreviewSize();
            camera.setPreviewCallback((data, source) -> decode(data, size));
            camera.startPreview();
        } catch (IOException | RuntimeException error) {
            stopPreview();
            message.setText("无法启动相机，请检查应用的相机权限。");
        }
    }

    private void stopPreview() {
        if (camera != null) {
            camera.setPreviewCallback(null);
            camera.release();
            camera = null;
        }
    }

    private void decode(byte[] data, Camera.Size size) {
        long now = android.os.SystemClock.elapsedRealtime();
        if (camera == null || data == null || now - lastDecode < 250) return;
        lastDecode = now;
        PlanarYUVLuminanceSource pixels = new PlanarYUVLuminanceSource(
                data, size.width, size.height, 0, 0, size.width, size.height, false);
        String result;
        try {
            BinaryBitmap bitmap = new BinaryBitmap(new HybridBinarizer(pixels));
            result = new QRCodeReader().decode(bitmap).getText();
        } catch (ReaderException unreadable) {
            return;
        }
        if (!isLoginUrl(result)) {
            message.setText("请扫描已填写服务地址生成的登录二维码。");
            return;
        }
        stopPreview();
        setResult(RESULT_OK, new Intent().putExtra("url", result));
        finish();
    }

    static boolean isLoginUrl(String value) {
        if (value == null || !MainActivity.ourOrigin(value)) return false;
        try {
            URI url = URI.create(value);
            if (url.getRawUserInfo() != null || url.getRawQuery() != null || url.getRawFragment() != null) {
                return false;
            }
            return url.getRawPath().matches(BuildConfig.PREFIX + "/scan/[A-Za-z0-9_-]{32}");
        } catch (IllegalArgumentException invalid) {
            return false;
        }
    }
}
