param([int]$TargetPid,[string]$Action,[string]$FileName)
$ErrorActionPreference='Stop'
$proc=Get-Process -Id $TargetPid
if($proc.ProcessName -ne 'free-desktop'){throw 'unexpected process'}
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Text;
public class FreeTestWindow {
 public delegate bool Each(IntPtr h, IntPtr param);
 [DllImport("user32.dll")] static extern bool EnumWindows(Each f,IntPtr l);
 [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h,out uint id);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h,StringBuilder name,int length);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h,StringBuilder name,int length);
 [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr FindWindow(string cls,string title);
 public static bool HasTray(){return FindWindow("Shell_TrayWnd",null)!=IntPtr.Zero;}
 [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
 [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr h,uint msg,IntPtr w,IntPtr l);
 [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Each f,IntPtr l);
 [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr h);
 [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr h);
 [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr h,uint msg,IntPtr w,string text,uint flags,uint timeout,out IntPtr result);
 public static string Choose(IntPtr win,bool confirm) {
  IntPtr button=IntPtr.Zero;
  string names="";
  EnumChildWindows(win,delegate(IntPtr h,IntPtr arg){
   if(!IsWindowVisible(h))return true;
   var c=new StringBuilder(160);GetClassName(h,c,c.Capacity);
   if(c.ToString()!="Button")return true;
   var title=new StringBuilder(160);GetWindowText(h,title,title.Capacity);
   var name=title.ToString().Replace("&","");
   names+=name+" ";
   if(confirm ? (name=="Ripristina"||(name.StartsWith("Torna all") && name.EndsWith("archivio precedente"))||name=="Salva ed esci"||name=="OK"||name=="Yes") : (name=="Annulla"||name=="Cancel"||name=="Abbrechen"))button=h;
   return true;
  },IntPtr.Zero);
  if(button!=IntPtr.Zero && PostMessage(button,245,IntPtr.Zero,IntPtr.Zero))return "selected "+names;
  return "unavailable "+names;
 }
 [DllImport("user32.dll",CharSet=CharSet.Unicode,EntryPoint="SendMessageTimeoutW")] static extern IntPtr GetField(IntPtr h,uint msg,IntPtr w,StringBuilder text,uint flags,uint timeout,out IntPtr result);
 [DllImport("user32.dll",EntryPoint="SendMessageTimeoutW")] static extern IntPtr SelectAll(IntPtr h,uint msg,IntPtr w,IntPtr end,uint flags,uint timeout,out IntPtr result);
 public static bool Fill(IntPtr win,string file) {
    IntPtr field=IntPtr.Zero,ok=IntPtr.Zero;
    EnumChildWindows(win,delegate(IntPtr h,IntPtr arg){
       if(!IsWindowVisible(h))return true;
       var c=new StringBuilder(160);GetClassName(h,c,c.Capacity);
       int id=GetDlgCtrlID(h);
       if(c.ToString()=="Edit"){
        if(id==1001 && System.IO.Directory.Exists(file))field=h;
        if(id==1001 && (file.EndsWith(".csv") || file.EndsWith(".xlsx") || file.EndsWith(".json"))){
          var txt=new StringBuilder(800);IntPtr value;
          GetField(h,13,new IntPtr(txt.Capacity),txt,2,2000,out value);
          if(txt.ToString()=="FREE" || txt.ToString()=="FREE"+System.IO.Path.GetExtension(file))field=h;
        }
        for(var p=h;p!=IntPtr.Zero && p!=win;p=GetParent(p)){
          int current=GetDlgCtrlID(p);
          if(current==1148 || current==1152)field=h;
        }
       }else if(c.ToString()=="Button" && id==1)ok=h;
       return true;
    },IntPtr.Zero);
    if(field==IntPtr.Zero||ok==IntPtr.Zero)return false;
    IntPtr result;
    if(SelectAll(field,177,IntPtr.Zero,new IntPtr(-1),2,2000,out result)==IntPtr.Zero)return false;
    if(SendMessageTimeout(field,194,new IntPtr(1),file,2,2000,out result)==IntPtr.Zero)return false;
    var text=new StringBuilder(1600);
    GetField(field,13,new IntPtr(text.Capacity),text,2,2000,out result);
    if(text.ToString()!=file)return false;
    System.Threading.Thread.Sleep(430);
    return PostMessage(ok,245,IntPtr.Zero,IntPtr.Zero);
 }
 public static IntPtr Find(int pid,bool dialog) {
   IntPtr win=IntPtr.Zero;
   EnumWindows(delegate(IntPtr h,IntPtr arg) {
    uint id; GetWindowThreadProcessId(h,out id);
    if(id!=pid)return true;
    var c=new StringBuilder(160);GetClassName(h,c,c.Capacity);
    var n=new StringBuilder(100);GetWindowText(h,n,n.Capacity);
    if(dialog?(IsWindowVisible(h)&&c.ToString()=="#32770"):(n.ToString()=="FREE"&&c.ToString()!="#32770")){win=h;return false;}
    return true;
   },IntPtr.Zero);
   return win;
 }
}
'@
$dialog=$Action -in 'file','cancel','confirm'
for($i=0;$i -lt 100;$i++){
  $window=[FreeTestWindow]::Find($TargetPid,$dialog)
  if($window -ne [IntPtr]::Zero){break}
  Start-Sleep -Milliseconds 100
}
if($window -eq [IntPtr]::Zero){throw 'dialog or window not found'}
if($Action -eq 'notray'){
 if([FreeTestWindow]::HasTray()){throw 'Unexpected Windows notification area'}
 if(![FreeTestWindow]::IsWindowVisible($window) -or [FreeTestWindow]::IsIconic($window)){throw 'Expected FREE open'}
 $Action='close'
}
if(!$dialog){
 if($Action -eq 'close'){[void][FreeTestWindow]::PostMessage($window,16,[IntPtr]::Zero,[IntPtr]::Zero);Start-Sleep -Milliseconds 300}
 Write-Output ("visible="+[FreeTestWindow]::IsWindowVisible($window)+" minimized="+[FreeTestWindow]::IsIconic($window))
 exit
}
if ($Action -eq 'file' -and [IO.Path]::IsPathRooted($FileName)) {
 for($tries=0;$tries -lt 12;$tries++){
  Start-Sleep -Milliseconds 180
  if([FreeTestWindow]::Fill($window,$FileName)){Write-Output 'native file selected';exit}
 }
}
if ($Action -in 'cancel','confirm'){
 Start-Sleep -Milliseconds 260
 $result=[FreeTestWindow]::Choose($window,($Action -eq 'confirm'))
 Write-Output $result
 if($result.StartsWith('selected ')){exit}
}
throw 'The expected FREE control was not found'
