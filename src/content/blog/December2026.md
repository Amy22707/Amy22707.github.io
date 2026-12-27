---
title: 26fall数算做题记录 - December
description: 2026.12做题记录
publishedAt: 2026-12-07
updatedAt: 2026-12-07
draft: false
pinned: false
pinOrder: 100
tags:
  - 算法
  - Cpp
  - 数据结构
---
# 2026.12.7
## [求逆序对数](http://dsa.openjudge.cn/2026dsachapter8/A/)
```cpp
#include<bits/stdc++.h>
using namespace std;
int a[200005],b[200005];
long long ans=0;
void merge(int l,int r){
    int mid=(l+r)>>1;
    if(l>=r) return;
    merge(l,mid);
    merge(mid+1,r);
    int i=l,j=mid+1,k=l;
    while(i<=mid&&j<=r){
        if(a[i]<=a[j]){
            b[k++]=a[i++];
        }
        else{
            ans+=(mid-i+1);
            b[k++]=a[j++];
        }
    }
    while(i<=mid) b[k++]=a[i++];
    while(j<=r) b[k++]=a[j++];
    for(int i=l;i<=r;i++) a[i]=b[i];
}
int main(){
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int n;
    while(cin>>n && n!=0){
        for(int i=0;i<n;i++){
            cin>>a[i];
        }
        ans=0;
        merge(0,n-1);
        cout<<ans<<endl;
    }
    return 0;
}
```

# 2026.12.8
## [距离排序](http://dsa.openjudge.cn/2026dsachapter8/B/)

`stable_sort()`底层使用归并排序，为稳定排序

```cpp
#include <bits/stdc++.h>
using namespace std;
struct Point {
    int x, y, z;
};
struct Edge {
    int u, v;
    int d;
};
bool cmp(const Edge &a, const Edge &b) {
    return a.d > b.d;
}
int main() {
    int n;
    cin >> n;
    Point p[10];
    vector<Edge> e;
    for (int i = 0; i < n; i++) {
        cin >> p[i].x >> p[i].y >> p[i].z;
    }
    for (int i = 0; i < n; i++) {
        for (int j = i + 1; j < n; j++) {
            int dx = p[i].x - p[j].x;
            int dy = p[i].y - p[j].y;
            int dz = p[i].z - p[j].z;
            int d = dx * dx + dy * dy + dz * dz;
            e.push_back({i, j, d});
        }
    }
    stable_sort(e.begin(), e.end(), cmp);
    cout << fixed << setprecision(2);
    for (auto a : e) {
        Point p1 = p[a.u];
        Point p2 = p[a.v];
        cout << "(" << p1.x << "," << p1.y << "," << p1.z << ")-"
             << "(" << p2.x << "," << p2.y << "," << p2.z << ")="
             << sqrt(a.d) << endl;
    }
    return 0;
}
```

## [方便记忆的电话号码](http://dsa.openjudge.cn/2026dsachapter8/C/)

1.`toupper()`转大写，`toloewr()`转小写

2.`str.insert(pos,str)`向字符串中插入

```cpp
#include<bits/stdc++.h>
using namespace std;
int main(){
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int n;
    cin>>n;
    string dict="22233344455566670778889990";
    map<string,int> mp;
    for(int i=0;i<n;i++){
        string s,temp="";
        cin>>s;
        for(char c:s){
           if(isdigit(c)) temp+=c;
           else if(c=='-') continue;
           else{
            c=toupper(c);
            temp+=dict[c-'A'];
            }
        }
        temp.insert(3,"-");
        mp[temp]++;
    }
    bool flag=0;
    for(auto &[k,v]:mp){
        if(v>1){
            flag=1;
            cout<<k<<' '<<v<<endl;
        }
    }
    if(!flag) cout<<"No duplicates."<<endl;
    return 0;
}
```

# 2026.12.14
## [拼写检查](http://dsa.openjudge.cn/2026dsachapter101112/A/)

双指针
```cpp
#include<bits/stdc++.h>
using namespace std;
int main(){
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    vector<string> dict;
    string s;
    while(cin>>s && s!="#"){
        dict.push_back(s);
    }
    int n=dict.size();
    while(cin>>s && s!="#"){
        vector<string> ans;
        bool flag=0;
        for(int i=0;i<n;i++){
            string t=dict[i];
            if(s==t){
                flag=1;
                break;
            }
            int m1=s.size(),m2=t.size();
            if(abs(m1-m2)>1) continue;
            int j=0,k=0,cnt=0;
            while(j<m1&&k<m2){
                if(s[j]==t[k]){
                    j++;
                    k++;
                }
                else{
                    if(m1>m2) j++;
                    else if(m1<m2) k++;
                    else{
                        j++;
                        k++;
                    }
                    cnt++;
                    if(cnt>1) break;
                }
            }
            if(cnt>1) continue;
            ans.push_back(t);
        }
        if(flag==1) cout<<s<<" is correct"<<endl;
        else{
            cout<<s<<":";
            for(auto x:ans) cout<<" "<<x;
            cout<<endl;
        }
    }
    return 0;
}
```

## [倒排文档](http://dsa.openjudge.cn/2026dsachapter101112/B/)

map不能按value排序，因此把map转为vector<set<string,int>>然后自定义排序。set默认从小到大排序。

```cpp
#include<bits/stdc++.h>
using namespace std;
bool cmp(pair<string,int> a,pair<string,int> b){
    if(a.second==b.second) return a.first<b.first;
    return a.second>b.second;
}
int main(){
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int r,n;
    string w;
    cin>>w>>n>>r;
    cin.ignore();
    string line;
    int ans=0;
    set<int> ansline;
    map<string,int> mp;
    for(int i=0;i<n;i++){
        getline(cin,line);
        stringstream ss(line);
        string s;
        while(ss>>s){
            mp[s]++;
            if(s==w){
                ans++;
                ansline.insert(i+1);
            }
        }
    }
    if(ans==0) cout<<-1<<endl;
    else{
        for(int i:ansline) cout<<i<<" ";
        cout<<endl;
    }
    vector<pair<string,int>> v(mp.begin(),mp.end());
    sort(v.begin(),v.end(),cmp);
    cout<<v[r-1].second;
    return 0;
}
```

## [开关问题](http://dsa.openjudge.cn/2026dsachapter101112/C/)

异或方程高斯消元

```cpp
#include<iostream>
#include<vector>
#include<algorithm>
#include<cmath>
using namespace std;
int main(){
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int k;
    int n;
    int a[30],b[30],mat[30][30];
    cin>>k;
    while(k--){
        cin>>n;
        for(int i=0;i<n;i++) cin>>a[i];
        for(int i=0;i<n;i++) cin>>b[i];
        for(int i=0;i<n;i++){
            for(int j=0;j<n;j++){
                mat[i][j]=0;
            }
        }
        int i,j;
        while(cin>>i>>j && i!=0 && j!=0){
            mat[j-1][i-1]=1;
        }
        for(int i=0;i<n;i++){
            mat[i][i]=1;
            mat[i][n]=a[i]^b[i];
        }
        int row=0;
        for(int col=0;col<n;col++){
            int pivot=row;
            while(pivot<n && mat[pivot][col]==0) pivot++;
            if(pivot==n) continue;
            for(int j=col;j<=n;j++){
                swap(mat[pivot][j],mat[row][j]);
            }
            for(int i=row+1;i<n;i++){
                if(mat[i][col]==1){
                    for(int j=col;j<=n;j++){
                        mat[i][j]^=mat[row][j];
                    }
                }
            }
            row++;
        }
        bool flag=1;
        for(int i=row;i<n;i++){
            if(mat[i][n]==1){
                flag=0;
                break;
            }
        }
        if(flag==0) cout<<"Oh,it's impossible~!!"<<endl;
        else{
            cout<<(1LL<<(n-row))<<endl;
        }
    }
    return 0;
}
```

## [四分树](http://dsa.openjudge.cn/2026dsachapter101112/D/)

```cpp
#include<bits/stdc++.h>
using namespace std;
int pre[515][515];
struct Node{
    int x,y,len;
};
int getsum(int x,int y,int len){
    int r=x+len-1;
    int c=y+len-1;
    return pre[r][c]-pre[x-1][c]-pre[r][y-1]+pre[x-1][y-1];
}
int main(){
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int k;
    cin>>k;
    while(k--){
        int n;
        cin>>n;
        for(int i=1;i<=n;i++){
            for(int j=1;j<=n;j++){
                int a;
                cin>>a;
                pre[i][j]=a+pre[i-1][j]+pre[i][j-1]-pre[i-1][j-1];
            }
        }
        queue<Node> q;
        q.push({1,1,n});
        string s="";
        while(!q.empty()){
            Node t=q.front();
            q.pop();
            int x=t.x,y=t.y,len=t.len;
            int sum=getsum(x,y,len);
            if(sum==0){
                s+="00";
            }
            else if(sum==len*len){
                s+="01";
            }
            else{
                s+="1";
                int h=len/2;
                q.push({x,y,h});
                q.push({x,y+h,h});
                q.push({x+h,y,h});
                q.push({x+h,y+h,h});
            }
        }
        while(s.size()%4!=0){
            s="0"+s;
        }
        string hex="0123456789ABCDEF";
        string ans="";
        for(int i=0;i<s.size();i+=4){
            int num=0;
            for(int j=i;j<i+4;j++){
                num=num*2+(s[j]-'0');
            }
            ans+=hex[num];
        }
        int p=0;
        while(p+1<ans.size() && ans[p]=='0'){
            p++;
        }
        cout<<ans.substr(p)<<"\n";
    }
    return 0;
}
```

## [字符串乘方](http://dsa.openjudge.cn/2026practicer/25A/)

```cpp
#include<iostream>
#include<vector>
#include<cmath>
#include<algorithm>
#include<string>
#include<sstream>
using namespace std;
int nxt[1000005];
int main(){
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    string s;
    while(cin>>s&&s!="."){
        nxt[0]=-1;
        int i=0,j=-1,n=s.size();
        while(i<n){
            if(j==-1||s[i]==s[j]){
                i++;
                j++;
                nxt[i]=j;
            }
            else{
                j=nxt[j];
            }
        }
        int t=n-nxt[n];
        if(n%t==0) cout<<n/t<<endl;
        else cout<<1<<endl;
    }
    return 0;
}
```

## [动态图连通性](http://dsa.openjudge.cn/2026practicer/25B/)

两连通块大小分别为a和b，合并后增加的路径数为$a*b$。

另：不开long long见祖宗。
```cpp
#include<iostream>
#include<vector>
#include<string>
#include<algorithm>
#define int long long
using namespace std;
int fa[200005],siz[200005];
int find(int x){
    if(fa[x]==x) return x;
    else{
        fa[x]=find(fa[x]);
        return fa[x];
    }
}
void merge(int x,int y){
    int fx=find(x),fy=find(y);
    if(fx==fy) return;
    if(siz[fx]<=siz[fy]) swap(fx,fy);
    fa[fy]=fx;
    siz[fx]+=siz[fy];

}
signed main(){
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int n,q;
    cin>>n>>q;
    int ans=0;
    for(int i=0;i<=n;i++){
        fa[i]=i;
        siz[i]=1;
    }
    for(int i=0;i<q;i++){
        int x,y;
        cin>>x>>y;
        int fx=find(x),fy=find(y);
        if(fx!=fy){
            ans+=siz[fx]*siz[fy];
            merge(x,y);
        }
        cout<<ans<<endl;
    }
    return 0;
}
```

# 2026.12.16
## [回文子序列](http://dsa.openjudge.cn/2026final/A/)

```cpp
#include<bits/stdc++.h>
using namespace std;
int a[500005];
map<int,int> mp;
int main(){
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int t,n;
    bool flag=0;
    cin>>t;
    while(t--){
        cin>>n;
        for(int i=0;i<n;i++){
            cin>>a[i];
            mp[a[i]]=0;
        }
        flag=0;
        for(int i=0;i<n;i++){
            if(i!=0&&i!=1){
                if(mp[a[i]]>1||(mp[a[i]]==1&&a[i-1]!=a[i])){
                    flag=1;
                    cout<<"YES"<<endl;
                    break;
                }
            }
            mp[a[i]]++;
        }
        if(flag==0) cout<<"NO"<<endl;
    }
    return 0;
}
```

## [Game on Adjacent Elements](http://dsa.openjudge.cn/2026final/B/)

```cpp
#include<bits/stdc++.h>
using namespace std;
int a[200005];
stack<int> st;
int main(){
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int t,n,cnt=0,x;
    cin>>t;
    while(t--){
        cin>>n;
        cnt=0;
        while(!st.empty()){
            st.pop();
        }
        for(int i=0;i<n;i++){
            cin>>x;
            st.push(x);
            while(st.size()>1){
                int t0=st.top();
                st.pop();
                int t1=st.top();
                st.pop();
                if(t0+t1!=0){
                    st.push(t1);
                    st.push(t0);
                    break;
                }
                else{
                    cnt++;
                }
            }
        }
        if(cnt%2==0) cout<<"Bob"<<endl;
        else cout<<"Alice"<<endl;
    }
    return 0;
}
```

## [Maximum Level Sum](http://dsa.openjudge.cn/2026final/C/)

```cpp
#include<bits/stdc++.h>
#define int long long
using namespace std;
const int MAXN=200005;
struct TreeNode{
    int left,right,val;
}tree[MAXN];
queue<int> q;
signed main(){
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int T,n,x,y,z,res;
    long long cnt=-2e14;
    cin>>T;
    while(T--){
        cin>>n;
        TreeNode a;
        a.left=a.right=a.val=0;
        cnt=-2e14;
        res=0;
        for(int i=0;i<MAXN;i++){
           tree[i]=a;
        }
        for(int i=1;i<=n;i++){
            cin>>x>>y>>z;
            TreeNode qaq;
            qaq.left=y;
            qaq.right=z;
            qaq.val=x;
            tree[i]=qaq;
        }
        while(!q.empty()) q.pop();
        q.push(1);
        int level=0;
        while(!q.empty()){
            int s=q.size();
            long long cursum=0;
            level++;
            for(int j=0;j<s;j++){
                TreeNode cur=tree[q.front()];
                q.pop();
                cursum+=cur.val;
                if(cur.left!=0) q.push(cur.left);
                if(cur.right!=0) q.push(cur.right);
            }
            if(cursum>cnt){
                cnt=cursum;
                res=level;
            }
        }
        cout<<res<<endl;
    }
    return 0;
}
```

## [发现它，抓住它](http://dsa.openjudge.cn/2026final/D/)

```cpp
#include<bits/stdc++.h>
using namespace std;
int fa[200005];
int find(int x){
    if(fa[x]==x) return x;
    fa[x]=find(fa[x]);
    return fa[x];
}
void merge(int x,int y){
    int fx=find(x),fy=find(y);
    if(fx!=fy){
        fa[fx]=fy;
    }
}
int main(){
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int t,n,m;
    char op;
    int x,y;
    cin>>t;
    while(t--){
        cin>>n>>m;
        for(int i=0;i<=2*n;i++) fa[i]=i;
        for(int i=0;i<m;i++){
            cin>>op>>x>>y;
            if(op=='D'){
                merge(x+n,y);
                merge(x,y+n);
            }
            else{
                int fx=find(x),fy=find(y),fxn=find(x+n),fyn=find(y+n);
                if(fx==fy) cout<<"In the same gang."<<endl;
                else if(fx==fyn||fy==fxn) cout<<"In different gangs."<<endl;
                else cout<<"Not sure yet."<<endl;
            }
        }

    }
    return 0;
}
```

## [Familiar? (II)](http://dsa.openjudge.cn/2026final/E/)

这辈子再也不会忘记小根堆的写法或者写错Dijkstra了。其实验证的话也可以三角不等式线性解法。
```cpp
#include<bits/stdc++.h>
#define int long long
using namespace std;

const int MAXN=200005;
const int INF=1LL<<60;

int d[MAXN],dist[MAXN],vis[MAXN];

signed main(){
    ios::sync_with_stdio(false);
    cin.tie(nullptr);
    int T;
    cin>>T;
    while(T--){
        int n,m,s;
        cin>>n>>m>>s;
        vector<vector<pair<int,int>>> g(n+1);
        priority_queue<
            pair<int,int>,
            vector<pair<int,int>>,
            greater<pair<int,int>>> q;
        for(int i=0;i<m;i++){
            int u,v,w;
            cin>>u>>v>>w;
            g[u].push_back({w,v});
        }

        for(int i=1;i<=n;i++){
            cin>>d[i];
            dist[i]=INF;
            vis[i]=0;
        }
        dist[s]=0;
        q.push({0,s});

        while(!q.empty()){
            int u=q.top().second;
            q.pop();

            if(vis[u]) continue;
            vis[u]=1;

            for(auto j:g[u]){
                int w=j.first;
                int v=j.second;

                if(dist[v]>dist[u]+w){
                    dist[v]=dist[u]+w;
                    q.push({dist[v],v});
                }
            }
        }
        bool flag=true;
        for(int i=1;i<=n;i++){
            if(dist[i]!=d[i]){
                flag=false;
                break;
            }
        }
        cout<<(flag?"YES":"NO")<<'\n';
    }
    return 0;
}
```