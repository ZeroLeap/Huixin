import com.mh.companion.OriginPolicy;

public class OriginPolicyTest {
  private static void check(boolean value, String label) { if(!value)throw new AssertionError(label); }
  private static void invalid(String value){try{OriginPolicy.normalize(value);throw new AssertionError("Accepted invalid origin");}catch(IllegalArgumentException expected){}}
  public static void main(String[] args){
    check(OriginPolicy.normalize("https://EXAMPLE.com:443/").equals("https://example.com"),"canonical HTTPS");
    check(OriginPolicy.permits("https://example.com","https://example.com/mobile/?x=1"),"same origin");
    check(OriginPolicy.permits("https://example.com:9443","https://example.com:9443/mobile/"),"custom TLS port");
    for(String bad:new String[]{"http://example.com","https://example.com.evil.test/","https://evil.test/example.com","https://example.com:444/","file:///etc/test","javascript:alert(1)","https://example.com@evil.test/","https://user@example.com/"})check(!OriginPolicy.permits("https://example.com",bad),"blocked target");
    for(String bad:new String[]{"http://example.com","https://user@example.com","https://example.com/path","https://example.com?token=test","https://example.com#test","https://example.com:0","https://example.com:99999","https://"})invalid(bad);
    System.out.println("OriginPolicy: 19 security checks passed");
  }
}
