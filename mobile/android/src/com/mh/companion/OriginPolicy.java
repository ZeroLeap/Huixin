package com.mh.companion;

import java.net.URI;
import java.net.URISyntaxException;
import java.util.Locale;

/** Exact HTTPS origin matching, shared with standalone JVM regression tests. */
public final class OriginPolicy {
    private OriginPolicy() {}
    public static String normalize(String value) {
        try {
            URI uri = new URI(value.trim());
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getRawUserInfo() != null
                    || uri.getRawQuery() != null || uri.getRawFragment() != null
                    || !(uri.getRawPath() == null || uri.getRawPath().isEmpty() || "/".equals(uri.getRawPath()))
                    || uri.getPort() == 0 || uri.getPort() > 65535) throw new IllegalArgumentException();
            String host = uri.getHost().toLowerCase(Locale.ROOT);
            return "https://" + host + (uri.getPort() == -1 || uri.getPort() == 443 ? "" : ":" + uri.getPort());
        } catch (URISyntaxException | NullPointerException ex) { throw new IllegalArgumentException("Invalid HTTPS origin"); }
    }
    public static boolean permits(String origin, String target) {
        try {
            URI uri = new URI(target);
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getHost() == null || uri.getRawUserInfo() != null) return false;
            String candidate = "https://" + uri.getHost() + (uri.getPort() == -1 ? "" : ":" + uri.getPort());
            return normalize(origin).equals(normalize(candidate));
        } catch (IllegalArgumentException | URISyntaxException ex) { return false; }
    }
}
